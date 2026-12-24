"""The Modal app for one chunk at a time. Legacy ``main.py`` is untouched.

Deploying this module only publishes code and builds an image. It does not
start a GPU container, invoke a function or spend credit. The first invocation
is still gated by the runbook (O-01, O-06 and the health preflight).

Shape:

* ``web`` is a CPU ASGI app with the existing ``/v1/*`` routes. It validates and
  records the run, then calls ``ChunkWorker.process.spawn()``. It never holds a
  request open for transcription.
* ``ChunkWorker`` is the GPU class. ``@modal.enter`` loads WhisperX once per
  container; ``process`` reads the durable run record and calls
  ``chunk_worker.execute_run`` with the real pipeline stages.
* ``worker_pipeline.build_web_deps`` / ``build_gpu_deps`` own the wiring. The
  web container does not claim readiness unless ``WORKER_PIPELINE_READY=1`` is
  present, which is an operator attestation that the GPU image is deployed and
  has passed the checklist.

Deliberate omissions from the image: the ``asd`` directory and the Anton font.
This worker analyses media; it does not render or run face detection, and O-03
is still unapproved. The legacy app keeps its own image.
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
from typing import Any

import modal

import chunk_worker as worker
import worker_pipeline

# --------------------------------------------------------------------------- #
# Names and deployment inputs                                                   #
# --------------------------------------------------------------------------- #

APP_NAME = "ai-podcast-clipper-chunk-worker"
VOLUME_NAME = "ai-podcast-clipper-model-cache"
RUN_DICT_NAME = "ai-podcast-clipper-runs"
SECRET_NAME = "ai-podcast-clipper-secret"

VOLUME_MOUNT = "/root/.cache/torch"

#: Must match the GPU the ledger will price. Read at deploy time so the class
#: and the reported ``ScanResult.gpu`` cannot disagree.
GPU = os.environ.get("WORKER_GPU", worker.DEFAULT_GPU)
if GPU not in worker.GPU_TYPES:
    raise ValueError(
        f"WORKER_GPU must be one of {', '.join(worker.GPU_TYPES)}, got {GPU!r}"
    )

ASR_MODEL = os.environ.get("ASR_MODEL", "large-v2")

#: Set by the operator at deploy time, **only after** the §1.1 checklist passes.
#: It is an attestation for the CPU web container, which cannot measure the GPU
#: stages itself. The GPU container ignores it and reports measured stages.
PIPELINE_READY = os.environ.get("WORKER_PIPELINE_READY") == "1"


def compute_build_id(directory: str | Path | None = None) -> str:
    """Deterministic identity of the worker source and pinned requirements.

    An explicit ``WORKER_BUILD_ID`` still wins (the operator may stamp a CI
    build). Without it the deployed image reports the same hash locally and
    remotely, so health cannot keep showing an old build after a redeploy.
    """

    base = Path(directory) if directory is not None else Path(__file__).parent
    digest = hashlib.sha256()
    for name in (
        "modal_chunk_worker.py",
        "chunk_worker.py",
        "worker_pipeline.py",
        "requirements.txt",
    ):
        path = base / name
        if not path.is_file():
            continue
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()[:40]


BUILD_ID = (os.environ.get("WORKER_BUILD_ID") or "").strip() or compute_build_id()

#: One chunk is at most `MAX_CHUNK_SEC`; 3x leaves room for cold-start-free
#: retries inside the function without inheriting the legacy 900 s whole-video
#: timeout.
CHUNK_FUNCTION_TIMEOUT_SEC = int(max(300, worker.MAX_CHUNK_SEC * 3))
WEB_TIMEOUT_SEC = 60
STARTUP_TIMEOUT_SEC = 900
SCALEDOWN_WINDOW_SEC = int(os.environ.get("WORKER_SCALEDOWN_WINDOW_SEC", "600"))


def _container_env(*, attest_web: bool = False) -> dict[str, str]:
    """Environment shared by the web and GPU containers.

    The build id must reach both, otherwise health omits it and the Node
    readiness gate refuses. The readiness attestation belongs to the web
    container only; the GPU container measures its stages instead.
    """

    env = {"WORKER_GPU": GPU, "ASR_MODEL": ASR_MODEL}
    if BUILD_ID:
        env["WORKER_BUILD_ID"] = BUILD_ID
    if attest_web and PIPELINE_READY:
        env["WORKER_PIPELINE_READY"] = "1"
    return env

# Keep WhisperX's Hugging Face cache on the mounted volume. Without this every
# cold start re-downloads several GB because only /root/.cache/torch is mounted.
os.environ.setdefault("HF_HOME", f"{VOLUME_MOUNT}/huggingface")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

# --------------------------------------------------------------------------- #
# Image, app and shared resources                                               #
# --------------------------------------------------------------------------- #

# Same CUDA base and pinned requirements as the legacy app. No ``asd`` and no
# font download: this worker does not render.
image = (
    modal.Image.from_registry(
        "nvidia/cuda:12.4.0-devel-ubuntu22.04", add_python="3.12"
    )
    .apt_install(["ffmpeg", "libgl1-mesa-glx", "libcudnn8", "libcudnn8-dev"])
    .pip_install_from_requirements("requirements.txt")
    .add_local_python_source("chunk_worker", "worker_pipeline")
)

app = modal.App(APP_NAME, image=image)
volume = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)
run_dict = modal.Dict.from_name(RUN_DICT_NAME, create_if_missing=True)
secret = modal.Secret.from_name(SECRET_NAME)


def _dispatch(run_id: str, request: worker.ScanRequest) -> None:
    """Hand a validated run to the GPU method without running it inline."""

    # The instance is a handle; constructing it does not start a container.
    ChunkWorker().process.spawn(run_id, request.to_payload())


# --------------------------------------------------------------------------- #
# GPU function                                                                  #
# --------------------------------------------------------------------------- #


@app.cls(
    image=image,
    gpu=GPU,
    env=_container_env(),
    secrets=[secret],
    volumes={VOLUME_MOUNT: volume},
    timeout=CHUNK_FUNCTION_TIMEOUT_SEC,
    startup_timeout=STARTUP_TIMEOUT_SEC,
    scaledown_window=SCALEDOWN_WINDOW_SEC,
    retries=0,
)
class ChunkWorker:
    """One warm container per section; the model loads once in ``@modal.enter``."""

    @modal.enter()
    def load(self) -> None:
        self.transcriber = worker_pipeline.WhisperXTranscriber(ASR_MODEL)
        self.transcriber.load()

        # Make freshly downloaded weights survive this container so the next
        # dispatch only pays for loading, not downloading.
        try:
            volume.commit()
        except Exception:
            # A read-only or already-committed volume is not fatal.
            pass

        self.runs = worker.ModalDictRunStore(run_dict)
        self.deps = worker_pipeline.build_gpu_deps(
            runs=self.runs,
            transcriber=self.transcriber,
        )

    @modal.method()
    def process(self, run_id: str, payload: dict[str, Any]) -> None:
        request = worker.ScanRequest.from_payload(payload)
        worker.execute_run(run_id, request, self.deps)


# --------------------------------------------------------------------------- #
# HTTP surface                                                                  #
# --------------------------------------------------------------------------- #


@app.function(
    image=image,
    secrets=[secret],
    timeout=WEB_TIMEOUT_SEC,
    scaledown_window=SCALEDOWN_WINDOW_SEC,
    env=_container_env(attest_web=True),
)
@modal.asgi_app()
def web() -> Any:
    runs = worker.ModalDictRunStore(run_dict)
    deps = worker_pipeline.build_web_deps(
        runs=runs,
        dispatch=_dispatch,
    )
    return worker.create_app(deps)
