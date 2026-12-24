"""Chunk worker: the ``/v1/*`` HTTP surface for one chunk of a source.

This file is deliberately separate from ``main.py``. The legacy app transcribes a
whole video in one request; this worker accepts a **chunk**, returns a run id
immediately, and is polled. Nothing here imports the legacy module.

What is implemented (and tested without a GPU):

  * request validation, including the SSRF host allowlist and the chunk-length
    guard;
  * durable run identity: a deterministic ``runId`` per ``Idempotency-Key``, the
    ``idem:`` and ``chunk:`` bindings written *before* any work is spawned;
  * the run state machine (``queued -> running -> done | failed | cancelled``);
  * cooperative cancellation;
  * the canonical transcript JSON and SHA-256 hash, byte-identical to the
    TypeScript implementation (shared golden fixture);
  * measured usage: GPU seconds and compute seconds come from a clock, and a run
    with no positive measurement fails instead of reporting zero.

This module is still the lifecycle half. The real stages live in
``worker_pipeline.py`` and are injected through the interfaces below
(:class:`MediaReader`, :class:`Transcriber`, :class:`ObservationExtractor`,
:class:`ArtifactUploader`). The ``Unavailable*`` placeholders remain the default,
so importing or deploying this module cannot spend money or invent a
``ScanResult``.

``/v1/health`` separates service availability from pipeline readiness. It
reports ``ready: false`` unless every stage in ``PIPELINE_STAGES`` is measured
(GPU container) or explicitly attested (web container after deployment). The
Node preflight refuses a worker that is not ready.

Keep the module importable with only the standard library: FastAPI is imported
inside :func:`create_app`, so hash and lifecycle tests run on a bare Python.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import tempfile
import threading
import time
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable, Protocol

# --------------------------------------------------------------------------- #
# Constants shared with the Node side                                            #
# --------------------------------------------------------------------------- #

RUN_STATES = ("queued", "running", "done", "failed", "cancelled")
TERMINAL_STATES = frozenset({"done", "failed", "cancelled"})

#: Refuse a range longer than this. The Node layout never exceeds 15 minutes per
#: chunk; a larger request is a bug or an attempt to make one dispatch expensive.
MAX_CHUNK_SEC = 900.0

#: ``<chunkId>:<attempt>`` — the same shape as ``contracts.ts``.
IDEMPOTENCY_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}:\d+$")

#: Upload object keys are relative paths; no scheme, no traversal.
UPLOAD_KEY_PATTERN = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_./-]*$")

YOUTUBE_HOSTS = ("youtube.com", "youtu.be")
TWITCH_HOSTS = ("twitch.tv",)

DEFAULT_GPU = "L40S"
#: Must match ``ScanResultSchema.gpu`` on the Node side.
GPU_TYPES = ("L40S", "T4")
MAX_ERROR_CHARS = 300
RUN_ID_PREFIX = "run_"

#: The stages a real chunk needs. Health is only ``ready`` when every one of
#: these is either measured (GPU container) or explicitly attested (web
#: container after the GPU image has been verified).
PIPELINE_STAGES = ("media", "asr", "observations", "upload")

#: Mirrors ``ChunkObservationsSchema`` in ``contracts.ts``.
OBSERVATION_RANGE_TOLERANCE_SEC = 2.0
MAX_SCENE_CUTS = 5_000
MAX_LOUDNESS_SAMPLES = 50_000
MAX_CHAT_BUCKETS = 50_000


class RequestError(ValueError):
    """A malformed request. The HTTP layer maps ``status`` to the response."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


class DependencyUnavailable(RuntimeError):
    """A stage the worker cannot perform yet. Never a user error."""


# --------------------------------------------------------------------------- #
# Transcript hashing (must match src/lib/pipeline/transcript.ts)                 #
# --------------------------------------------------------------------------- #


def round3(value: float) -> int | float:
    """Round to three decimals the way JavaScript's ``Math.round`` does.

    Python's built-in ``round`` is banker's rounding, which disagrees with JS on
    exact halves. ``floor(x + 0.5)`` matches ``Math.round`` for every finite x.
    An integral result is rendered as an int so ``json.dumps`` emits ``600`` and
    not ``600.0``.
    """

    scaled = float(value) * 1000.0
    rounded = math.floor(scaled + 0.5)
    result = rounded / 1000.0
    return int(result) if result.is_integer() else result


def canonical_transcript_json(transcript: dict[str, Any]) -> str:
    """The exact string both languages hash.

    Key order is part of the contract (``chunkId, sourceId, startSec, endSec,
    model, words``), as is ``ensure_ascii=False`` and the compact separators.
    """

    words = [
        [word["word"], round3(float(word["start"])), round3(float(word["end"]))]
        for word in transcript["words"]
    ]
    payload = {
        "chunkId": transcript["chunkId"],
        "sourceId": transcript["sourceId"],
        "startSec": round3(float(transcript["startSec"])),
        "endSec": round3(float(transcript["endSec"])),
        "model": transcript.get("model"),
        "words": words,
    }
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


def transcript_hash(transcript: dict[str, Any]) -> str:
    canonical = canonical_transcript_json(transcript)
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return f"sha256:{digest}"


# --------------------------------------------------------------------------- #
# Request validation                                                            #
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class ScanRequest:
    source_id: str
    chunk_id: str
    section_id: str | None
    source: dict[str, Any]
    start_sec: float
    end_sec: float
    asr: str
    approval_id: str | None
    idempotency_key: str

    def to_payload(self) -> dict[str, Any]:
        """The ``ScanChunkRequest`` body plus the internal dispatch identity.

        The HTTP body carries the key in a header. Modal's GPU method receives a
        dict instead, so the key travels with it. ``validate_scan_request``
        ignores the extra field on the way back in.
        """

        payload: dict[str, Any] = {
            "sourceId": self.source_id,
            "chunkId": self.chunk_id,
            "source": dict(self.source),
            "startSec": self.start_sec,
            "endSec": self.end_sec,
            "asr": self.asr,
            "idempotencyKey": self.idempotency_key,
        }
        if self.section_id is not None:
            payload["sectionId"] = self.section_id
        if self.approval_id is not None:
            payload["approvalId"] = self.approval_id
        return payload

    @classmethod
    def from_payload(cls, payload: Any) -> "ScanRequest":
        if not isinstance(payload, dict):
            raise RequestError(400, "payload must be a JSON object")
        return validate_scan_request(payload, payload.get("idempotencyKey"))


def _require_str(payload: dict[str, Any], key: str) -> str:
    value = payload.get(key)
    if not isinstance(value, str) or value == "":
        raise RequestError(400, f"{key} must be a non-empty string")
    return value


def _require_number(payload: dict[str, Any], key: str) -> float:
    value = payload.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise RequestError(400, f"{key} must be a number")
    number = float(value)
    if not math.isfinite(number):
        raise RequestError(400, f"{key} must be finite")
    return number


def _host_of(url: str) -> str:
    from urllib.parse import urlsplit

    parsed = urlsplit(url)
    if parsed.scheme not in ("http", "https"):
        raise RequestError(400, "source URL must be http(s)")
    host = (parsed.hostname or "").lower()
    if host == "":
        raise RequestError(400, "source URL has no host")
    return host


def validate_source_locator(source: Any) -> dict[str, Any]:
    if not isinstance(source, dict):
        raise RequestError(400, "source must be an object")

    kind = source.get("kind")
    if kind == "UPLOAD":
        key = source.get("key")
        if not isinstance(key, str) or not UPLOAD_KEY_PATTERN.match(key):
            raise RequestError(400, "UPLOAD source.key is not a valid object key")
        if ".." in key.split("/"):
            raise RequestError(400, "UPLOAD source.key must not traverse")
        return {"kind": "UPLOAD", "key": key}

    if kind in ("YOUTUBE", "TWITCH"):
        url = source.get("url")
        if not isinstance(url, str) or url == "":
            raise RequestError(400, f"{kind} source.url is required")
        host = _host_of(url)
        allowed = YOUTUBE_HOSTS if kind == "YOUTUBE" else TWITCH_HOSTS
        if not any(host == base or host.endswith("." + base) for base in allowed):
            raise RequestError(
                400, f"{kind} source URL is outside the allowlist: {host}"
            )
        return {"kind": kind, "url": url}

    raise RequestError(400, "source.kind must be UPLOAD, YOUTUBE or TWITCH")


def validate_idempotency_key(key: Any) -> str:
    if not isinstance(key, str) or not IDEMPOTENCY_PATTERN.match(key):
        raise RequestError(
            400, "Idempotency-Key must look like '<chunkId>:<attempt>'"
        )
    return key


def validate_scan_request(
    payload: Any, idempotency_key: Any
) -> ScanRequest:
    if not isinstance(payload, dict):
        raise RequestError(400, "request body must be a JSON object")

    key = validate_idempotency_key(idempotency_key)

    source_id = _require_str(payload, "sourceId")
    chunk_id = _require_str(payload, "chunkId")
    start_sec = _require_number(payload, "startSec")
    end_sec = _require_number(payload, "endSec")

    if start_sec < 0:
        raise RequestError(400, "startSec must be >= 0")
    if end_sec <= start_sec:
        raise RequestError(400, "endSec must be greater than startSec")
    if end_sec - start_sec > MAX_CHUNK_SEC:
        raise RequestError(
            400,
            f"chunk is {end_sec - start_sec:.0f}s, longer than the "
            f"{MAX_CHUNK_SEC:.0f}s limit",
        )

    asr = payload.get("asr")
    if asr not in ("local", "modal"):
        raise RequestError(400, "asr must be 'local' or 'modal'")

    section_id = payload.get("sectionId")
    if section_id is not None and (
        not isinstance(section_id, str) or section_id == ""
    ):
        raise RequestError(400, "sectionId must be a non-empty string when present")

    approval_id = payload.get("approvalId")
    if approval_id is not None and (
        not isinstance(approval_id, str) or approval_id == ""
    ):
        raise RequestError(400, "approvalId must be a non-empty string when present")

    # The key names the chunk it belongs to. A mismatch means a caller bug that
    # would make run adoption pick the wrong run.
    key_chunk = key.rsplit(":", 1)[0]
    if key_chunk != chunk_id:
        raise RequestError(
            400,
            f"Idempotency-Key names chunk {key_chunk!r}, not {chunk_id!r}",
        )

    return ScanRequest(
        source_id=source_id,
        chunk_id=chunk_id,
        section_id=section_id,
        source=validate_source_locator(payload.get("source")),
        start_sec=start_sec,
        end_sec=end_sec,
        asr=asr,
        approval_id=approval_id,
        idempotency_key=key,
    )


# --------------------------------------------------------------------------- #
# Run records and the durable store                                             #
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class RunRecord:
    run_id: str
    chunk_id: str
    source_id: str
    idempotency_key: str
    state: str = "queued"
    progress: float = 0.0
    stage: str | None = None
    error: str | None = None
    result: dict[str, Any] | None = None
    created_at: float = 0.0
    updated_at: float = 0.0

    def __post_init__(self) -> None:
        if self.state not in RUN_STATES:
            raise ValueError(f"unknown run state: {self.state}")

    def handle(self) -> dict[str, Any]:
        """The wire shape; matches ``RunHandleSchema``."""

        handle: dict[str, Any] = {
            "runId": self.run_id,
            "state": self.state,
            "progress": min(1.0, max(0.0, float(self.progress))),
            "chunkId": self.chunk_id,
            "idempotencyKey": self.idempotency_key,
        }
        if self.stage:
            handle["stage"] = self.stage
        if self.error:
            handle["error"] = self.error
        if self.result is not None:
            handle["result"] = self.result
        return handle

    def to_dict(self) -> dict[str, Any]:
        return {
            "runId": self.run_id,
            "chunkId": self.chunk_id,
            "sourceId": self.source_id,
            "idempotencyKey": self.idempotency_key,
            "state": self.state,
            "progress": self.progress,
            "stage": self.stage,
            "error": self.error,
            "result": self.result,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "RunRecord":
        return cls(
            run_id=data["runId"],
            chunk_id=data["chunkId"],
            source_id=data["sourceId"],
            idempotency_key=data["idempotencyKey"],
            state=data.get("state", "queued"),
            progress=float(data.get("progress", 0.0)),
            stage=data.get("stage"),
            error=data.get("error"),
            result=data.get("result"),
            created_at=float(data.get("createdAt", 0.0)),
            updated_at=float(data.get("updatedAt", 0.0)),
        )


class RunStore(Protocol):
    """Durable run storage. Keys are namespaced: run/idem/chunk/cancel."""

    def get(self, run_id: str) -> RunRecord | None:
        ...

    def put(self, record: RunRecord) -> None:
        ...

    def create(self, record: RunRecord) -> bool:
        """Insert only if absent. False means an identical run already exists."""
        ...

    def get_by_idem(self, key: str) -> str | None:
        ...

    def bind_idem(self, key: str, run_id: str) -> None:
        ...

    def get_by_chunk(self, chunk_id: str) -> str | None:
        ...

    def bind_chunk(self, chunk_id: str, run_id: str) -> None:
        ...

    def request_cancel(self, run_id: str) -> None:
        ...

    def is_cancelled(self, run_id: str) -> bool:
        ...


class MemoryRunStore:
    """Process-local store. Correct, but not durable across a restart.

    Used by tests and by ``default_deps()`` when Modal is not importable. It says
    so in health (``buildId`` carries the mode) rather than pretending.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._runs: dict[str, RunRecord] = {}
        self._idem: dict[str, str] = {}
        self._chunks: dict[str, str] = {}
        self._cancel: set[str] = set()

    def get(self, run_id: str) -> RunRecord | None:
        with self._lock:
            return self._runs.get(run_id)

    def put(self, record: RunRecord) -> None:
        with self._lock:
            self._runs[record.run_id] = record

    def create(self, record: RunRecord) -> bool:
        with self._lock:
            if record.run_id in self._runs:
                return False
            self._runs[record.run_id] = record
            return True

    def get_by_idem(self, key: str) -> str | None:
        with self._lock:
            return self._idem.get(key)

    def bind_idem(self, key: str, run_id: str) -> None:
        with self._lock:
            self._idem[key] = run_id

    def get_by_chunk(self, chunk_id: str) -> str | None:
        with self._lock:
            return self._chunks.get(chunk_id)

    def bind_chunk(self, chunk_id: str, run_id: str) -> None:
        with self._lock:
            self._chunks[chunk_id] = run_id

    def request_cancel(self, run_id: str) -> None:
        with self._lock:
            self._cancel.add(run_id)

    def is_cancelled(self, run_id: str) -> bool:
        with self._lock:
            return run_id in self._cancel


class ModalDictRunStore:
    """``modal.Dict``-backed store, duck-typed so ``modal`` need not be installed.

    Modal Dicts offer ``get``/``put[]``/``in`` but no compare-and-set. ``create``
    is therefore a contains-then-put, which two simultaneous POSTs can both win.
    The deterministic ``runId`` means a lost race still points at the same run;
    the executor's writes are authoritative and overwrite the initial ``queued``
    record. Stated here rather than hidden: this is at-most-once identity, not a
    linearisable lock.
    """

    RUN_PREFIX = "run:"
    IDEM_PREFIX = "idem:"
    CHUNK_PREFIX = "chunk:"
    CANCEL_PREFIX = "cancel:"

    def __init__(self, dictionary: Any) -> None:
        self._dict = dictionary

    def get(self, run_id: str) -> RunRecord | None:
        raw = self._dict.get(self.RUN_PREFIX + run_id)
        return None if raw is None else RunRecord.from_dict(raw)

    def put(self, record: RunRecord) -> None:
        self._dict.put(self.RUN_PREFIX + record.run_id, record.to_dict())

    def create(self, record: RunRecord) -> bool:
        key = self.RUN_PREFIX + record.run_id
        if key in self._dict:
            return False
        self._dict.put(key, record.to_dict())
        return True

    def get_by_idem(self, key: str) -> str | None:
        value = self._dict.get(self.IDEM_PREFIX + key)
        return value if isinstance(value, str) else None

    def bind_idem(self, key: str, run_id: str) -> None:
        self._dict.put(self.IDEM_PREFIX + key, run_id)

    def get_by_chunk(self, chunk_id: str) -> str | None:
        value = self._dict.get(self.CHUNK_PREFIX + chunk_id)
        return value if isinstance(value, str) else None

    def bind_chunk(self, chunk_id: str, run_id: str) -> None:
        self._dict.put(self.CHUNK_PREFIX + chunk_id, run_id)

    def request_cancel(self, run_id: str) -> None:
        self._dict.put(self.CANCEL_PREFIX + run_id, True)

    def is_cancelled(self, run_id: str) -> bool:
        return bool(self._dict.get(self.CANCEL_PREFIX + run_id))


def run_id_for(idempotency_key: str) -> str:
    """Deterministic identity: the same key can never create a second run."""

    digest = hashlib.sha256(idempotency_key.encode("utf-8")).hexdigest()
    return RUN_ID_PREFIX + digest[:24]


# --------------------------------------------------------------------------- #
# Stage interfaces and honest placeholders                                      #
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class MediaRange:
    source: dict[str, Any]
    start_sec: float
    end_sec: float

    @property
    def duration_sec(self) -> float:
        return self.end_sec - self.start_sec


@dataclass(frozen=True)
class MediaBundle:
    """What a ranged read produced.

    Audio is always present. Video is optional: an audio-only source (or a
    source whose video extraction failed) still yields a valid transcript and a
    loudness-only observations object.
    """

    audio_path: Path
    video_path: Path | None = None


class MediaReader(Protocol):
    """Fetch just the requested range and produce a mono WAV.

    Real implementations must never download the whole object: use a ranged
    ``GetObject`` or ``ffmpeg -ss/-t`` against a presigned URL. Returning a bare
    ``Path`` is still accepted for older fakes.
    """

    available: bool

    def read_range(self, media: MediaRange, dest_dir: Path) -> Path | MediaBundle:
        ...


class Transcriber(Protocol):
    """WhisperX (or another ASR) over a WAV, returning chunk-local words.

    ``transcribe`` must return:

      * ``words``: ``[{word, start, end}]`` with **chunk-local** seconds;
      * ``modelId`` (or the injected ``model_id``);
      * ``audioDurationSec``: the duration ffprobe measured on the WAV;
      * ``verified``: true only when codec, sample rate, channels and duration
        passed the segment checks. The Node side refuses an unverified chunk.
    """

    available: bool
    model_id: str

    def transcribe(
        self,
        audio_path: Path,
        *,
        source_id: str,
        chunk_id: str,
        start_sec: float,
        end_sec: float,
    ) -> dict[str, Any]:
        ...


class ObservationExtractor(Protocol):
    """Scene cuts and loudness samples, in global seconds.

    ``video_path`` is ``None`` for an audio-only source. The extractor must
    still return a valid ``ChunkObservations`` object (empty ``sceneCuts``).
    """

    available: bool

    def extract(
        self,
        media_path: Path,
        *,
        start_sec: float,
        end_sec: float,
        chunk_id: str,
        video_path: Path | None = None,
    ) -> dict[str, Any]:
        ...


class ArtifactUploader(Protocol):
    available: bool

    def upload_file(self, local_path: Path, key: str) -> None:
        ...

    def upload_json(self, payload: dict[str, Any], key: str) -> None:
        ...

    def delete(self, key: str) -> None:
        """Best-effort removal of a partially uploaded run."""
        ...


class UnavailableMediaReader:
    available = False

    def read_range(self, media: MediaRange, dest_dir: Path) -> Path:
        raise DependencyUnavailable(
            "media access is not implemented: inject a MediaReader for UPLOAD "
            "or a yt-dlp reader for URLs"
        )


class UnavailableTranscriber:
    available = False
    model_id = "unconfigured"

    def transcribe(self, audio_path: Path, **_: Any) -> dict[str, Any]:
        raise DependencyUnavailable(
            "ASR is not implemented in this skeleton: inject a Transcriber "
            "backed by the pinned WhisperX stack"
        )


class UnavailableObservationExtractor:
    available = False

    def extract(self, media_path: Path, **_: Any) -> dict[str, Any]:
        raise DependencyUnavailable(
            "scene/loudness extraction is not implemented: inject an "
            "ObservationExtractor"
        )


class UnavailableUploader:
    available = False

    def upload_file(self, local_path: Path, key: str) -> None:
        raise DependencyUnavailable(
            "artifact upload is not implemented: inject an ArtifactUploader"
        )

    def upload_json(self, payload: dict[str, Any], key: str) -> None:
        raise DependencyUnavailable(
            "artifact upload is not implemented: inject an ArtifactUploader"
        )

    def delete(self, key: str) -> None:
        raise DependencyUnavailable(
            "artifact cleanup is not implemented: inject an ArtifactUploader"
        )


# --------------------------------------------------------------------------- #
# Dependencies and measured usage                                               #
# --------------------------------------------------------------------------- #


@dataclass
class WorkerDeps:
    runs: RunStore
    media: MediaReader
    transcriber: Transcriber
    uploader: ArtifactUploader
    observations: ObservationExtractor | None = None
    #: Wall clock for timestamps; monotonic for durations.
    wall_clock: Callable[[], float] = time.time
    monotonic: Callable[[], float] = time.monotonic
    #: How a submitted run is started. See ``ThreadSpawner``.
    spawn: Callable[[Callable[[], None]], None] = field(
        default_factory=lambda: ThreadSpawner()
    )
    #: Modal wiring: when set, it replaces ``spawn`` and is called with the run
    #: id and the validated request. The GPU function reads the run back from
    #: the durable store; it is never passed live objects.
    dispatch: Callable[[str, ScanRequest], None] | None = None
    gpu: str = DEFAULT_GPU
    build_id: str | None = None
    #: Declared model identity for a web container that cannot load WhisperX.
    #: The GPU container reports the loaded transcriber's value instead.
    model_id: str | None = None
    volume_warm: bool = False
    #: Operator attestation for a CPU container that cannot measure the GPU
    #: stages. When present it is authoritative for the stages it names; the
    #: GPU container leaves it ``None`` and reports measured availability.
    pipeline: dict[str, bool] | None = None
    #: Health is ``ready`` only when every one of these stages is true.
    required_stages: tuple[str, ...] = PIPELINE_STAGES
    #: Non-secret configuration diagnostics for this container. Presence
    #: flags and missing variable names only; never values.
    configuration: dict[str, Any] | None = None


class ThreadSpawner:
    """Runs the job in a daemon thread. LOCAL DEVELOPMENT ONLY.

    On Modal the web endpoint must call ``.spawn()`` on the GPU function instead
    of doing the work in the web container. Inject that callable in ``default_deps``
    when the real app is written; this class exists so the skeleton is runnable
    and testable.
    """

    def __call__(self, job: Callable[[], None]) -> None:
        threading.Thread(target=job, daemon=True).start()


def redact(message: str) -> str:
    """Keep an error readable without leaking a presigned URL or token."""

    text = str(message)
    # Cut query strings, which is where signatures and tokens live.
    text = re.sub(r"(https?://[^\s?#]+)[^\s]*", r"\1", text)
    text = re.sub(r"(?i)(bearer|token|secret|password)\s*[=:]\s*\S+", r"\1=***", text)
    return text[:MAX_ERROR_CHARS]


def measured_usage(
    *,
    audio_duration_sec: float,
    stage_seconds: list[float],
    gpu_seconds: float,
) -> dict[str, Any]:
    """Validate the measured numbers; never synthesise them.

    A zero or negative measurement is a bug or a placeholder, not a free run.
    The Node workflow refuses a zero-``gpuSeconds`` result for the same reason.
    """

    compute_seconds = sum(seconds for seconds in stage_seconds if seconds > 0)
    if not math.isfinite(gpu_seconds) or gpu_seconds <= 0:
        raise DependencyUnavailable(
            "No GPU time was measured; refusing to report a zero-cost run"
        )
    if not math.isfinite(compute_seconds) or compute_seconds <= 0:
        raise DependencyUnavailable(
            "No compute time was measured; refusing to report a zero-cost run"
        )
    if not math.isfinite(audio_duration_sec) or audio_duration_sec <= 0:
        raise DependencyUnavailable("audio duration was not measured")

    return {
        "gpuSeconds": round3(gpu_seconds),
        "computeSeconds": round3(compute_seconds),
        "audioDurationSec": round3(audio_duration_sec),
        # Keep full precision: rounding a small positive RTF to 0 would make a
        # valid measurement fail the wire contract, which requires > 0.
        "realtimeFactor": audio_duration_sec / compute_seconds,
    }


# --------------------------------------------------------------------------- #
# Result wire-contract check (mirrors ScanResultSchema)                         #
# --------------------------------------------------------------------------- #


def _is_number(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _nonempty(value: Any) -> bool:
    return isinstance(value, str) and value != ""


def scan_result_problems(result: Any) -> list[str]:
    """Return every way ``result`` would fail ``ScanResultSchema``.

    The worker is the only producer of this object and the orchestrator's parser
    is strict, so a malformed result must fail here rather than be published and
    rejected on the other side of the wire. This mirrors the shape checks in
    ``src/lib/contracts.ts`` (not its upstream cost policy: a zero ``gpuSeconds``
    is structurally valid there but is refused by ``measured_usage`` above).
    """

    if not isinstance(result, dict):
        return ["result must be an object"]

    problems: list[str] = []

    if not _nonempty(result.get("chunkId")):
        problems.append("chunkId must be a non-empty string")
    if not _is_int(result.get("candidateCount")) or result["candidateCount"] < 0:
        problems.append("candidateCount must be a non-negative integer")

    for key in ("gpuSeconds", "computeSeconds"):
        value = result.get(key)
        if not _is_number(value) or value < 0:
            problems.append(f"{key} must be a non-negative number")
    for key in ("audioDurationSec", "realtimeFactor"):
        value = result.get(key)
        if not _is_number(value) or value <= 0:
            problems.append(f"{key} must be a positive number")

    if not _nonempty(result.get("modelId")):
        problems.append("modelId must be a non-empty string")
    if result.get("gpu") not in GPU_TYPES:
        problems.append(f"gpu must be one of {', '.join(GPU_TYPES)}")

    artifacts = result.get("artifacts")
    if not isinstance(artifacts, dict):
        return problems + ["artifacts must be an object"]

    for key in ("audioKey", "transcriptKey", "transcriptHash"):
        if not _nonempty(artifacts.get(key)):
            problems.append(f"artifacts.{key} must be a non-empty string")

    audio_duration = artifacts.get("audioDurationSec")
    if not _is_number(audio_duration) or audio_duration <= 0:
        problems.append("artifacts.audioDurationSec must be a positive number")

    word_count = artifacts.get("wordCount")
    if not _is_int(word_count) or word_count <= 0:
        problems.append("artifacts.wordCount must be a positive integer")

    if not isinstance(artifacts.get("verified"), bool):
        problems.append("artifacts.verified must be a boolean")

    if "audioBytes" in artifacts:
        audio_bytes = artifacts["audioBytes"]
        if not _is_int(audio_bytes) or audio_bytes < 0:
            problems.append("artifacts.audioBytes must be a non-negative integer")
    if "sceneCount" in artifacts:
        scene_count = artifacts["sceneCount"]
        if not _is_int(scene_count) or scene_count < 0:
            problems.append("artifacts.sceneCount must be a non-negative integer")
    if "observationsKey" in artifacts and not _nonempty(
        artifacts["observationsKey"]
    ):
        problems.append("artifacts.observationsKey must be a non-empty string")
    if "rmsPeak" in artifacts:
        rms_peak = artifacts["rmsPeak"]
        if not _is_number(rms_peak) or not 0 <= rms_peak <= 1:
            problems.append("artifacts.rmsPeak must be between 0 and 1")

    return problems


def validate_scan_result(result: Any) -> None:
    """Raise ``DependencyUnavailable`` if the result cannot cross the wire."""

    problems = scan_result_problems(result)
    if problems:
        raise DependencyUnavailable(
            "worker produced a result that violates the wire contract: "
            + "; ".join(problems)
        )


# --------------------------------------------------------------------------- #
# Submission (idempotent)                                                       #
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class SubmitResult:
    handle: dict[str, Any]
    created: bool


class ScanSubmitter:
    def __init__(self, deps: WorkerDeps) -> None:
        self.deps = deps

    def submit(self, request: ScanRequest) -> SubmitResult:
        """Accept the work and return immediately.

        Order matters: the run record, the ``idem:`` binding and the ``chunk:``
        binding are all written **before** ``spawn``. A reply lost after this
        point is recoverable by ``/v1/runs/by-chunk/{chunkId}``.
        """

        existing_id = self.deps.runs.get_by_idem(request.idempotency_key)
        if existing_id is not None:
            existing = self.deps.runs.get(existing_id)
            if existing is not None:
                return SubmitResult(handle=existing.handle(), created=False)

        run_id = run_id_for(request.idempotency_key)
        now = self.deps.wall_clock()
        record = RunRecord(
            run_id=run_id,
            chunk_id=request.chunk_id,
            source_id=request.source_id,
            idempotency_key=request.idempotency_key,
            state="queued",
            progress=0.0,
            stage="queued",
            created_at=now,
            updated_at=now,
        )

        created = self.deps.runs.create(record)
        # Bind before spawn: adoption is read-only and must work even if the
        # reply never reaches the caller.
        self.deps.runs.bind_idem(request.idempotency_key, run_id)
        self.deps.runs.bind_chunk(request.chunk_id, run_id)

        if not created:
            # The deterministic run id already exists (a lost binding, or two
            # simultaneous first POSTs). Never spawn a second executor for it.
            existing = self.deps.runs.get(run_id)
            return SubmitResult(
                handle=(existing or record).handle(), created=False
            )

        if self.deps.dispatch is not None:
            # Modal: the web container must not run the GPU work itself.
            self.deps.dispatch(run_id, request)
        else:
            self.deps.spawn(lambda: execute_run(run_id, request, self.deps))
        return SubmitResult(handle=record.handle(), created=True)


# --------------------------------------------------------------------------- #
# Observation contract (mirrors ChunkObservationsSchema)                        #
# --------------------------------------------------------------------------- #


def normalise_dbfs(dbfs: float) -> float:
    """Map dBFS to 0..1 with the same floor ``signals.ts`` uses."""

    if not math.isfinite(dbfs) or dbfs <= -60.0:
        return 0.0
    if dbfs >= 0.0:
        return 1.0
    return min(1.0, max(0.0, (dbfs + 60.0) / 60.0))


def rms_peak_normalised(loudness: list[dict[str, Any]] | None) -> float:
    """The 0..1 persisted peak; Node remains authoritative for ranking."""

    values: list[float] = []
    for sample in loudness or []:
        if not isinstance(sample, dict):
            continue
        if _is_number(sample.get("rmsDbfs")):
            values.append(float(sample["rmsDbfs"]))
    if not values:
        return 0.0
    return round3(normalise_dbfs(max(values)))


def observations_problems(
    observations: Any,
    *,
    chunk_id: str,
    start_sec: float,
    end_sec: float,
) -> list[str]:
    """Return every way ``observations`` would fail ``ChunkObservationsSchema``.

    The ±2 s window is the same one ``summariseChunkObservations`` enforces. A
    timestamp outside the chunk is a bug, not something to filter silently.
    """

    if not isinstance(observations, dict):
        return ["observations must be an object"]

    problems: list[str] = []
    if observations.get("chunkId") != chunk_id:
        problems.append(
            f"chunkId must be {chunk_id!r}, got {observations.get('chunkId')!r}"
        )

    lower = start_sec - OBSERVATION_RANGE_TOLERANCE_SEC
    upper = end_sec + OBSERVATION_RANGE_TOLERANCE_SEC

    cuts = observations.get("sceneCuts")
    if not isinstance(cuts, list):
        problems.append("sceneCuts must be an array")
    elif len(cuts) > MAX_SCENE_CUTS:
        problems.append(f"sceneCuts exceeds {MAX_SCENE_CUTS} entries")
    else:
        for index, cut in enumerate(cuts):
            if not _is_number(cut) or float(cut) < 0:
                problems.append(f"sceneCuts[{index}] must be finite and >= 0")
            elif not lower <= float(cut) <= upper:
                problems.append(
                    f"sceneCuts[{index}] at {cut} is outside "
                    f"[{start_sec}, {end_sec}]"
                )

    loudness = observations.get("loudness")
    if not isinstance(loudness, list):
        problems.append("loudness must be an array")
    elif len(loudness) > MAX_LOUDNESS_SAMPLES:
        problems.append(f"loudness exceeds {MAX_LOUDNESS_SAMPLES} entries")
    else:
        for index, sample in enumerate(loudness):
            if not isinstance(sample, dict):
                problems.append(f"loudness[{index}] must be an object")
                continue
            at_sec = sample.get("atSec")
            if not _is_number(at_sec) or float(at_sec) < 0:
                problems.append(f"loudness[{index}].atSec must be finite and >= 0")
            elif not lower <= float(at_sec) <= upper:
                problems.append(
                    f"loudness[{index}].atSec at {at_sec} is outside "
                    f"[{start_sec}, {end_sec}]"
                )
            rms = sample.get("rmsDbfs")
            if not _is_number(rms) or float(rms) > 0:
                problems.append(f"loudness[{index}].rmsDbfs must be finite and <= 0")

    chat = observations.get("chat")
    if chat is not None:
        if not isinstance(chat, list):
            problems.append("chat must be an array when present")
        elif len(chat) > MAX_CHAT_BUCKETS:
            problems.append(f"chat exceeds {MAX_CHAT_BUCKETS} entries")
        else:
            for index, bucket in enumerate(chat):
                if not isinstance(bucket, dict):
                    problems.append(f"chat[{index}] must be an object")
                    continue
                at_sec = bucket.get("atSec")
                if not _is_number(at_sec) or float(at_sec) < 0:
                    problems.append(
                        f"chat[{index}].atSec must be finite and >= 0"
                    )
                elif not lower <= float(at_sec) <= upper:
                    problems.append(
                        f"chat[{index}].atSec at {at_sec} is outside "
                        f"[{start_sec}, {end_sec}]"
                    )
                count = bucket.get("count")
                if not _is_int(count) or count < 0:
                    problems.append(
                        f"chat[{index}].count must be a non-negative integer"
                    )

    return problems


def validate_observations(
    observations: Any,
    *,
    chunk_id: str,
    start_sec: float,
    end_sec: float,
) -> dict[str, Any]:
    """Validate and canonicalise observations before they can be uploaded."""

    problems = observations_problems(
        observations,
        chunk_id=chunk_id,
        start_sec=start_sec,
        end_sec=end_sec,
    )
    if problems:
        raise DependencyUnavailable(
            "observations violate ChunkObservationsSchema: " + "; ".join(problems)
        )

    assert isinstance(observations, dict)
    cleaned: dict[str, Any] = {
        "chunkId": chunk_id,
        "sceneCuts": sorted(
            {
                round3(float(cut))
                for cut in observations.get("sceneCuts", [])
            }
        ),
        "loudness": [
            {
                "atSec": round3(float(sample["atSec"])),
                "rmsDbfs": round3(float(sample["rmsDbfs"])),
            }
            for sample in observations.get("loudness", [])
        ],
    }
    chat = observations.get("chat")
    if chat is not None:
        cleaned["chat"] = [
            {
                "atSec": round3(float(bucket["atSec"])),
                "count": int(bucket["count"]),
            }
            for bucket in chat
        ]
    return cleaned


# --------------------------------------------------------------------------- #
# Execution                                                                     #
# --------------------------------------------------------------------------- #


def _cleanup_uploads(deps: WorkerDeps, keys: list[str]) -> None:
    """Remove artifacts from a run that will not reach ``done``.

    Best effort: a cleanup failure must not replace the original error, and an
    object that was never created is a no-op for S3.
    """

    deleter = getattr(deps.uploader, "delete", None)
    if deleter is None:
        return
    for key in keys:
        try:
            deleter(key)
        except Exception:
            pass


def _publish(
    deps: WorkerDeps,
    run_id: str,
    *,
    state: str | None = None,
    progress: float | None = None,
    stage: str | None = None,
    error: str | None = None,
    result: dict[str, Any] | None = None,
) -> RunRecord | None:
    record = deps.runs.get(run_id)
    if record is None:
        return None
    if record.state in TERMINAL_STATES:
        return record
    updated = replace(
        record,
        state=state or record.state,
        progress=record.progress if progress is None else progress,
        stage=stage if stage is not None else record.stage,
        error=error if error is not None else record.error,
        result=result if result is not None else record.result,
        updated_at=deps.wall_clock(),
    )
    deps.runs.put(updated)
    return updated


def _cancel_requested(deps: WorkerDeps, run_id: str) -> bool:
    if not deps.runs.is_cancelled(run_id):
        return False
    _publish(
        deps,
        run_id,
        state="cancelled",
        stage="cancelled",
        error="cancelled by operator",
        progress=0.0,
    )
    return True


def clean_words(raw: Any) -> list[dict[str, Any]]:
    """Keep only usable words, the way the Node schema would.

    A word with non-finite times, a negative start or an end before its start is
    dropped rather than uploaded. An empty result is a failure, not an empty
    transcript: ``wordCount`` must be positive before a chunk can complete.
    """

    if not isinstance(raw, list):
        raise DependencyUnavailable("transcriber returned no word list")

    cleaned: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        word = item.get("word")
        if not isinstance(word, str) or word.strip() == "":
            continue
        try:
            start = float(item.get("start"))
            end = float(item.get("end"))
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(start) and math.isfinite(end)):
            continue
        if start < 0 or end <= start:
            continue
        cleaned.append({"word": word, "start": start, "end": end})

    if not cleaned:
        raise DependencyUnavailable(
            "transcriber returned no usable words; an empty transcript cannot "
            "be verified"
        )
    return cleaned


def execute_run(run_id: str, request: ScanRequest, deps: WorkerDeps) -> None:
    """Run one chunk end to end.

    Every stage boundary publishes progress and checks the cancel flag. A
    cancellation stops *further* work; it cannot refund GPU time already spent,
    which the review UI must say explicitly.

    Artifact writes are treated as a transaction: a partial upload, a cancel
    after upload, or a final contract failure removes what was written, so a
    retry never adopts half a run.
    """

    record = deps.runs.get(run_id)
    if record is None or record.state in TERMINAL_STATES:
        return

    started = deps.monotonic()
    stage_seconds: list[float] = []
    uploaded: list[str] = []
    _publish(deps, run_id, state="running", progress=0.02, stage="fetching")
    if _cancel_requested(deps, run_id):
        return

    try:
        with tempfile.TemporaryDirectory(prefix=f"chunk-{request.chunk_id}-") as tmp:
            dest = Path(tmp)
            media = MediaRange(
                source=request.source,
                start_sec=request.start_sec,
                end_sec=request.end_sec,
            )

            stage_start = deps.monotonic()
            read = deps.media.read_range(media, dest)
            if isinstance(read, MediaBundle):
                audio_path = read.audio_path
                video_path = read.video_path
            else:
                # Backward compatible with fakes that returned a bare Path.
                audio_path = Path(read)
                video_path = None
            if not audio_path.exists() or audio_path.stat().st_size <= 0:
                raise DependencyUnavailable(
                    "media reader produced no audio for the requested range"
                )
            stage_seconds.append(deps.monotonic() - stage_start)
            _publish(deps, run_id, progress=0.2, stage="transcribing")
            if _cancel_requested(deps, run_id):
                return

            stage_start = deps.monotonic()
            transcript = deps.transcriber.transcribe(
                audio_path,
                source_id=request.source_id,
                chunk_id=request.chunk_id,
                start_sec=request.start_sec,
                end_sec=request.end_sec,
            )
            stage_seconds.append(deps.monotonic() - stage_start)
            _publish(deps, run_id, progress=0.75, stage="analysing")
            if _cancel_requested(deps, run_id):
                return

            stage_start = deps.monotonic()
            observations: dict[str, Any] | None = None
            if deps.observations is not None and deps.observations.available:
                raw_observations = deps.observations.extract(
                    audio_path,
                    start_sec=request.start_sec,
                    end_sec=request.end_sec,
                    chunk_id=request.chunk_id,
                    video_path=video_path,
                )
                observations = validate_observations(
                    raw_observations,
                    chunk_id=request.chunk_id,
                    start_sec=request.start_sec,
                    end_sec=request.end_sec,
                )
            stage_seconds.append(deps.monotonic() - stage_start)

            audio_key = (
                f"sources/{request.source_id}/chunks/{request.chunk_id}/audio.wav"
            )
            transcript_key = f"transcripts/{request.source_id}/{request.chunk_id}.json"
            observations_key = (
                f"observations/{request.source_id}/{request.chunk_id}.json"
            )

            canonical = {
                "chunkId": request.chunk_id,
                "sourceId": request.source_id,
                "startSec": request.start_sec,
                "endSec": request.end_sec,
                "model": transcript.get("model")
                or getattr(deps.transcriber, "model_id", ""),
                "words": clean_words(transcript.get("words")),
            }

            words = canonical["words"]
            model_id = str(canonical["model"] or "").strip()
            if model_id == "":
                raise DependencyUnavailable(
                    "transcriber reported no model id; a result without a "
                    "model cannot be measured"
                )
            canonical["model"] = model_id
            digest = transcript_hash(canonical)

            audio_duration = float(transcript["audioDurationSec"])
            verified = bool(transcript.get("verified"))
            audio_bytes = int(audio_path.stat().st_size)

            # A provisional measurement lets us refuse an invalid result before
            # spending an upload. It is replaced by the final measurement that
            # includes upload time.
            provisional_usage = measured_usage(
                audio_duration_sec=audio_duration,
                stage_seconds=stage_seconds,
                gpu_seconds=deps.monotonic() - started,
            )

            artifacts: dict[str, Any] = {
                "audioKey": audio_key,
                "audioDurationSec": provisional_usage["audioDurationSec"],
                "audioBytes": audio_bytes,
                "transcriptKey": transcript_key,
                "transcriptHash": digest,
                "wordCount": len(words),
                "verified": verified,
            }
            if observations is not None:
                artifacts["observationsKey"] = observations_key
                artifacts["sceneCount"] = len(observations["sceneCuts"])
                artifacts["rmsPeak"] = rms_peak_normalised(
                    observations.get("loudness")
                )

            # Never upload a result the orchestrator's parser would reject. A
            # bad GPU label or zero word count is a worker bug; failing here
            # leaves no objects behind.
            validate_scan_result(
                {
                    "chunkId": request.chunk_id,
                    "candidateCount": 0,
                    "modelId": model_id,
                    "gpu": deps.gpu,
                    **provisional_usage,
                    "artifacts": artifacts,
                }
            )

            if _cancel_requested(deps, run_id):
                return

            # Register the key before the write so a partial object is cleaned
            # up when the write raises.
            uploaded.append(audio_key)
            deps.uploader.upload_file(audio_path, audio_key)
            uploaded.append(transcript_key)
            deps.uploader.upload_json(
                {**canonical, "hash": digest, "words": words},
                transcript_key,
            )
            if observations is not None:
                uploaded.append(observations_key)
                deps.uploader.upload_json(observations, observations_key)

            # A cancel that arrived while the uploads ran must not be
            # overwritten by a "done" write, and its objects are cleaned up.
            if _cancel_requested(deps, run_id):
                _cleanup_uploads(deps, uploaded)
                return

            usage = measured_usage(
                audio_duration_sec=audio_duration,
                stage_seconds=stage_seconds,
                gpu_seconds=deps.monotonic() - started,
            )
            result = {
                "chunkId": request.chunk_id,
                "candidateCount": 0,
                "modelId": model_id,
                "gpu": deps.gpu,
                **usage,
                "artifacts": artifacts,
            }
            validate_scan_result(result)

            _publish(deps, run_id, state="done", progress=1.0, stage="done", result=result)
    except DependencyUnavailable as error:
        _cleanup_uploads(deps, uploaded)
        _publish(
            deps,
            run_id,
            state="failed",
            stage="failed",
            error=redact(str(error)),
        )
    except Exception as error:  # pragma: no cover - defensive
        _cleanup_uploads(deps, uploaded)
        _publish(
            deps,
            run_id,
            state="failed",
            stage="failed",
            error=redact(f"{type(error).__name__}: {error}"),
        )


# --------------------------------------------------------------------------- #
# Health                                                                        #
# --------------------------------------------------------------------------- #


def _disk_free_mb() -> int:
    try:
        usage = shutil.disk_usage("/")
    except OSError:
        return 0
    return int(usage.free // (1024 * 1024))


def build_health(deps: WorkerDeps) -> dict[str, Any]:
    """``/v1/health`` without loading a model or touching the network.

    Availability and readiness are separate. ``ffmpeg``/``ffprobe``/``asrRemote``
    answer "is the service alive"; ``ready`` and ``pipeline`` answer "could a
    chunk actually complete". A skeleton deployment is available but not ready.

    The web container cannot load WhisperX, so it may carry an operator
    attestation in ``deps.pipeline`` (set only after the GPU image is deployed
    and verified). Without that attestation the placeholders keep every stage
    false and the Node preflight refuses to dispatch.
    """

    measured = {
        "media": bool(getattr(deps.media, "available", False)),
        "asr": bool(getattr(deps.transcriber, "available", False)),
        "observations": deps.observations is not None
        and bool(getattr(deps.observations, "available", False)),
        "upload": bool(getattr(deps.uploader, "available", False)),
    }
    if deps.pipeline is None:
        pipeline = measured
        source = "measured"
    else:
        pipeline = {
            stage: bool(deps.pipeline.get(stage, measured[stage]))
            for stage in PIPELINE_STAGES
        }
        source = "declared"

    required = deps.required_stages or ()
    ready = all(pipeline.get(stage, False) for stage in required)

    health: dict[str, Any] = {
        "ffmpeg": shutil.which("ffmpeg") is not None,
        "ffprobe": shutil.which("ffprobe") is not None,
        "ytdlp": shutil.which("yt-dlp") is not None,
        # Rendering is local; the worker never claims font support.
        "fonts": False,
        "diskFreeMb": _disk_free_mb(),
        "asrLocal": False,
        "asrRemote": pipeline["asr"],
        "modelId": deps.model_id
        or getattr(deps.transcriber, "model_id", "unconfigured"),
        "volumeWarm": bool(deps.volume_warm),
        "pipeline": pipeline,
        "pipelineSource": source,
        "ready": ready,
    }
    if deps.build_id:
        health["buildId"] = deps.build_id
    if deps.configuration is not None:
        health["configuration"] = deps.configuration
        health["configProblems"] = list(
            deps.configuration.get("missing", [])
        )
    return health


# --------------------------------------------------------------------------- #
# Default wiring                                                                #
# --------------------------------------------------------------------------- #


def default_deps() -> WorkerDeps:
    """Placeholders unless the environment supplies a real Modal Dict.

    Even with a Modal Dict this still has no transcriber, so health reports
    ``asrRemote: false`` and no chunk can complete. That is intentional: the
    skeleton is deployable, not functional.
    """

    runs: RunStore = MemoryRunStore()
    volume_warm = False

    try:  # pragma: no cover - requires modal
        import modal  # type: ignore

        dict_name = os.environ.get("MODAL_RUN_DICT_NAME")
        if dict_name:
            runs = ModalDictRunStore(modal.Dict.from_name(dict_name, create_if_missing=True))
            volume_warm = os.environ.get("MODAL_VOLUME_WARM") == "1"
    except Exception:
        # No Modal, or no dict configured: keep the in-memory store. Health
        # reports the missing build id, so the caller can tell the difference.
        runs = MemoryRunStore()

    return WorkerDeps(
        runs=runs,
        media=UnavailableMediaReader(),
        transcriber=UnavailableTranscriber(),
        observations=UnavailableObservationExtractor(),
        uploader=UnavailableUploader(),
        gpu=os.environ.get("WORKER_GPU", DEFAULT_GPU),
        build_id=os.environ.get("WORKER_BUILD_ID"),
        volume_warm=volume_warm,
    )


# --------------------------------------------------------------------------- #
# HTTP layer (FastAPI imported lazily)                                          #
# --------------------------------------------------------------------------- #


def create_app(deps: WorkerDeps | None = None) -> Any:
    """Build the FastAPI app. Raises ImportError when FastAPI is absent."""

    from fastapi import FastAPI, Header, HTTPException, Response
    from fastapi.responses import JSONResponse

    resolved = deps or default_deps()
    submitter = ScanSubmitter(resolved)
    # The legacy approved secret carries ``AUTH_TOKEN``; the new worker names it
    # ``WORKER_AUTH_TOKEN``. Accept the legacy name as a fallback so the existing
    # secret keeps working, but never serve without a token.
    expected_token = (
        os.environ.get("WORKER_AUTH_TOKEN")
        or os.environ.get("AUTH_TOKEN")
        or ""
    ).strip()

    def check_auth(authorization: str | None) -> None:
        if expected_token == "":
            # A worker without a configured token must not be reachable. Failing
            # closed is the only safe default; this is a deployment error.
            raise HTTPException(
                status_code=503,
                detail="worker authentication is not configured",
            )
        if authorization != f"Bearer {expected_token}":
            # Never echo the token or the header value.
            raise HTTPException(status_code=401, detail="unauthorized")

    app = FastAPI(title="chunk-worker", version="0.2.0-pipeline")

    @app.get("/v1/health")
    def health(
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        check_auth(authorization)
        return build_health(resolved)

    # `response_model=None` keeps FastAPI from trying to resolve the deferred
    # return annotation against this function-local import.
    @app.post("/v1/scan", status_code=202, response_model=None)
    def scan(
        payload: dict[str, Any],
        authorization: str | None = Header(default=None),
        idempotency_key: str | None = Header(
            default=None, alias="Idempotency-Key"
        ),
    ) -> Any:
        check_auth(authorization)
        try:
            request = validate_scan_request(payload, idempotency_key)
        except RequestError as error:
            raise HTTPException(status_code=error.status, detail=error.message)

        submitted = submitter.submit(request)
        # 202 for new work, 200 for an idempotent replay of the same key.
        status = 202 if submitted.created else 200
        return JSONResponse(status_code=status, content=submitted.handle)

    # Declared before `/v1/runs/{run_id}` so "by-chunk" is not read as a run id.
    @app.get("/v1/runs/by-chunk/{chunk_id}")
    def run_by_chunk(
        chunk_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        check_auth(authorization)
        run_id = resolved.runs.get_by_chunk(chunk_id)
        record = None if run_id is None else resolved.runs.get(run_id)
        if record is None:
            raise HTTPException(status_code=404, detail="no run for this chunk")
        return record.handle()

    @app.get("/v1/runs/{run_id}")
    def run_status(
        run_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        check_auth(authorization)
        record = resolved.runs.get(run_id)
        if record is None:
            raise HTTPException(status_code=404, detail="unknown run")
        return record.handle()

    @app.post(
        "/v1/runs/{run_id}/cancel",
        status_code=204,
        response_class=Response,
        # `from __future__ import annotations` leaves `-> Response` unresolved
        # against the local FastAPI import, so opt out of response modelling.
        response_model=None,
    )
    def cancel(
        run_id: str,
        authorization: str | None = Header(default=None),
    ) -> Response:
        check_auth(authorization)
        record = resolved.runs.get(run_id)
        if record is None:
            # Cleanup treats an unknown run as already stopped.
            return Response(status_code=204)
        resolved.runs.request_cancel(run_id)
        if record.state == "queued":
            resolved.runs.put(
                replace(
                    record,
                    state="cancelled",
                    stage="cancelled",
                    error="cancelled before start",
                    updated_at=resolved.wall_clock(),
                )
            )
        return Response(status_code=204)

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        return {"status": "ok"}

    return app


try:  # pragma: no cover - depends on the local environment
    app = create_app()
except ImportError:  # FastAPI is optional: the stdlib core must stay importable.
    app = None
