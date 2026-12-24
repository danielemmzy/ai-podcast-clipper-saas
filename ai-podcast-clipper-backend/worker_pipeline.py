"""Real chunk-pipeline stages, with dependency injection kept at the edges.

This module is the implementation half of T-015/T-021. It deliberately does not
import ``main.py``: the legacy app builds its own ``modal.App`` at import time.
``chunk_worker.py`` owns the lifecycle, contract and HTTP surface; this file owns
the perception and storage stages that lifecycle calls.

Three rules shape the code:

1. **Heavy imports are lazy.** ``boto3``, ``scenedetect``, ``whisperx`` and
   ``torch`` are imported inside the method that needs them. Importing this
   module on a laptop (or in a CPU web container) must not load CUDA, a model or
   an S3 client.
2. **Every external effect is injectable.** Tests pass a fake command runner,
   S3 client, probe or ASR backend. No test needs a GPU, a network or ffmpeg.
3. **The worker never invents a measurement.** A probe that cannot report a
   duration fails the run; it does not default to the requested length.

Media access is deliberately ranged. An upload is read through a short-lived
presigned ``GetObject`` URL and ffmpeg's input seeking (``-ss`` before ``-i``),
which lets ffmpeg issue HTTP range requests instead of downloading the whole
object. ``download_file`` is never called here.
"""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import wave
from array import array
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

import chunk_worker as worker

# --------------------------------------------------------------------------- #
# Constants shared with the Node summariser                                     #
# --------------------------------------------------------------------------- #

#: Every range in the pipeline uses the same ±2 s proof window.
RANGE_TOLERANCE_SEC = 2.0
SEGMENT_DURATION_TOLERANCE_SEC = 2.0

#: A fixed detector threshold is part of determinism. Do not let a library
#: default drift between runs.
SCENE_THRESHOLD = 27.0
SCENE_MIN_LEN_FRAMES = 15

#: Loudness windows. The worker emits raw dBFS; Node computes the 95th
#: percentile and the ranking signal.
LOUDNESS_WINDOW_SEC = 0.5
AUDIO_FLOOR_DBFS = -60.0
AUDIO_SAMPLE_RATE = 16_000
AUDIO_CHANNELS = 1
AUDIO_SAMPLE_WIDTH = 2

#: URL sources stay behind the existing ingestion approval. The reader is
#: implemented, but refuses unless this flag is explicitly on.
URL_SOURCES_ENV = "WORKER_ALLOW_URL_SOURCES"

#: A presigned URL is a capability. Keep it short-lived and never log it.
PRESIGN_TTL_SEC = 300
COMMAND_TIMEOUT_SEC = 180


# --------------------------------------------------------------------------- #
# Small helpers                                                                 #
# --------------------------------------------------------------------------- #


def _default_run(args: Sequence[str], timeout_sec: int) -> str:
    """Run a command and return stdout, or raise a redacted failure."""

    completed = subprocess.run(
        list(args),
        capture_output=True,
        text=True,
        timeout=timeout_sec,
        check=False,
    )
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "").strip()
        raise worker.DependencyUnavailable(
            worker.redact(
                f"command failed ({completed.returncode}): {detail or 'no output'}"
            )
        )
    return completed.stdout


def _finite(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def normalise_dbfs(dbfs: float) -> float:
    """Map dBFS to 0..1 the way ``signals.ts`` does. 0 dBFS is 1."""

    if not math.isfinite(dbfs) or dbfs <= AUDIO_FLOOR_DBFS:
        return 0.0
    if dbfs >= 0:
        return 1.0
    return min(1.0, max(0.0, (dbfs - AUDIO_FLOOR_DBFS) / -AUDIO_FLOOR_DBFS))


def rms_peak_normalised(loudness: Sequence[Mapping[str, Any]]) -> float:
    """The 0..1 peak the artifact contract accepts.

    ``ScanArtifacts.rmsPeak`` is a 0..1 number, not the negative dBFS value
    ``summariseChunkObservations`` calls ``rmsPeakDbfs``. Node remains the
    authority for ranking; this is only the persisted peak evidence.
    """

    values = [
        float(sample["rmsDbfs"])
        for sample in loudness
        if isinstance(sample, Mapping)
        and _finite(sample.get("rmsDbfs")) is not None
    ]
    if not values:
        return 0.0
    return worker.round3(normalise_dbfs(max(values)))


# --------------------------------------------------------------------------- #
# S3 configuration and clients                                                  #
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class S3Config:
    """The approved storage configuration, read from the worker environment."""

    bucket: str
    endpoint: str | None = None
    region: str | None = None
    presign_ttl_sec: int = PRESIGN_TTL_SEC

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "S3Config":
        source = os.environ if env is None else env
        bucket = (source.get("S3_BUCKET_NAME") or "").strip()
        if bucket == "":
            raise worker.DependencyUnavailable(
                "S3_BUCKET_NAME is not configured; the worker cannot reach media"
            )
        return cls(
            bucket=bucket,
            endpoint=(source.get("S3_ENDPOINT") or "").strip() or None,
            region=(source.get("AWS_REGION") or "").strip() or None,
        )


def create_s3_client(config: S3Config, *, env: Mapping[str, str] | None = None) -> Any:
    """The same path-style, checksum-conservative client the legacy app uses.

    Imported lazily so this module stays importable without boto3.
    """

    import boto3  # type: ignore
    from botocore.config import Config  # type: ignore

    source = os.environ if env is None else env
    session = boto3.session.Session(
        aws_access_key_id=source.get("AWS_ACCESS_KEY_ID"),
        aws_secret_access_key=source.get("AWS_SECRET_ACCESS_KEY"),
        region_name=config.region,
    )
    return session.client(
        "s3",
        endpoint_url=config.endpoint,
        config=Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},
            # botocore >= 1.36 adds CRC32 checksums to every request by default,
            # which some S3-compatible providers reject.
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
        ),
    )


def _safe_key(key: str) -> str:
    if not isinstance(key, str) or not worker.UPLOAD_KEY_PATTERN.match(key):
        raise worker.DependencyUnavailable(f"invalid object key: {key!r}")
    if ".." in key.split("/"):
        raise worker.DependencyUnavailable("object key must not traverse")
    return key


# --------------------------------------------------------------------------- #
# ffprobe and segment proof                                                     #
# --------------------------------------------------------------------------- #


def probe_audio(
    path: Path,
    *,
    ffprobe: str = "ffprobe",
    run: Callable[[Sequence[str], int], str] | None = None,
) -> dict[str, Any]:
    """Read a real audio probe. A missing duration is ``None``, never assumed."""

    runner = run or _default_run
    output = runner(
        [
            ffprobe,
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_streams",
            "-show_format",
            str(path),
        ],
        60,
    )
    try:
        parsed = json.loads(output)
    except (TypeError, ValueError) as error:
        raise worker.DependencyUnavailable(
            f"ffprobe returned non-JSON: {error}"
        ) from error

    streams = parsed.get("streams") if isinstance(parsed, dict) else None
    audio = None
    if isinstance(streams, list):
        audio = next(
            (
                stream
                for stream in streams
                if isinstance(stream, dict)
                and stream.get("codec_type") == "audio"
            ),
            None,
        )
    container = parsed.get("format") if isinstance(parsed, dict) else None
    duration = None
    if isinstance(container, dict):
        duration = _finite(container.get("duration"))
    if duration is None and isinstance(audio, dict):
        duration = _finite(audio.get("duration"))

    sample_rate = None
    channels = None
    codec_name = None
    if isinstance(audio, dict):
        sample_rate = _finite(audio.get("sample_rate"))
        channels = _finite(audio.get("channels"))
        codec_name = audio.get("codec_name")

    return {
        "hasAudio": audio is not None,
        "durationSec": duration,
        "sampleRate": int(sample_rate) if sample_rate is not None else None,
        "channels": int(channels) if channels is not None else None,
        "codecName": codec_name,
        "formatName": (container or {}).get("format_name"),
    }


def verify_audio(
    probe: Mapping[str, Any],
    expected_duration_sec: float,
    *,
    tolerance_sec: float = SEGMENT_DURATION_TOLERANCE_SEC,
) -> tuple[bool, list[str]]:
    """The worker's own proof that the segment is the range it asked for.

    Stricter than Node's duration-only proof on purpose: this is the last point
    before paid transcription, so a stereo or 44.1 kHz fragment is refused here.
    """

    reasons: list[str] = []
    if not probe.get("hasAudio"):
        reasons.append("segment has no audio stream")
    if probe.get("codecName") != "pcm_s16le":
        reasons.append(f"expected pcm_s16le, got {probe.get('codecName') or 'none'}")
    if probe.get("sampleRate") != AUDIO_SAMPLE_RATE:
        reasons.append(
            f"expected {AUDIO_SAMPLE_RATE} Hz, got {probe.get('sampleRate') or 'unknown'}"
        )
    if probe.get("channels") != AUDIO_CHANNELS:
        reasons.append(
            f"expected {AUDIO_CHANNELS} channel, got {probe.get('channels') or 'unknown'}"
        )

    actual = _finite(probe.get("durationSec"))
    if actual is None:
        reasons.append("segment duration is unknown")
    elif abs(actual - expected_duration_sec) > tolerance_sec:
        reasons.append(
            f"requested {expected_duration_sec:.3f} s but got {actual:.3f} s "
            f"({abs(actual - expected_duration_sec):.3f} s off)"
        )

    return (not reasons, reasons)


# --------------------------------------------------------------------------- #
# Media access                                                                  #
# --------------------------------------------------------------------------- #


class SourceMediaReader:
    """Fetch only the requested range and produce audio (and optional video).

    The upload path presigns a short-lived ``GetObject`` URL and lets ffmpeg
    seek with ``-ss`` before ``-i``. That is the range request: ffmpeg asks the
    HTTP server for the bytes around the seek point instead of the worker
    downloading the object. The URL path is implemented but gated on
    ``WORKER_ALLOW_URL_SOURCES=1`` because URL ingestion is a separate approval.
    """

    available = True

    def __init__(
        self,
        config: S3Config,
        *,
        client: Any | None = None,
        allow_url_sources: bool | None = None,
        ffmpeg: str = "ffmpeg",
        ffprobe: str = "ffprobe",
        run: Callable[[Sequence[str], int], str] | None = None,
        probe: Callable[[Path], dict[str, Any]] | None = None,
        presign: Callable[[str], str] | None = None,
        extract_video: bool = True,
        command_timeout_sec: int = COMMAND_TIMEOUT_SEC,
    ) -> None:
        self.config = config
        self._client = client
        self._allow_url_sources = (
            os.environ.get(URL_SOURCES_ENV) == "1"
            if allow_url_sources is None
            else allow_url_sources
        )
        self._ffmpeg = ffmpeg
        self._ffprobe = ffprobe
        self._run = run or _default_run
        self._probe = probe or (lambda path: probe_audio(path, ffprobe=ffprobe, run=self._run))
        self._presign = presign
        self._extract_video = extract_video
        self._timeout = command_timeout_sec

    def _s3(self) -> Any:
        if self._client is None:
            self._client = create_s3_client(self.config)
        return self._client

    def _presigned_url(self, key: str) -> str:
        if self._presign is not None:
            return self._presign(key)
        return self._s3().generate_presigned_url(
            "get_object",
            Params={"Bucket": self.config.bucket, "Key": key},
            ExpiresIn=self.config.presign_ttl_sec,
        )

    def read_range(self, media: worker.MediaRange, dest_dir: Path) -> worker.MediaBundle:
        if not isinstance(media, worker.MediaRange):
            raise worker.DependencyUnavailable("media reader received an invalid range")
        if media.duration_sec <= 0:
            raise worker.DependencyUnavailable("media range has no duration")
        if media.duration_sec > worker.MAX_CHUNK_SEC:
            raise worker.DependencyUnavailable(
                f"media range is {media.duration_sec:.0f}s, longer than the "
                f"{worker.MAX_CHUNK_SEC:.0f}s limit"
            )

        dest = Path(dest_dir)
        dest.mkdir(parents=True, exist_ok=True)

        kind = media.source.get("kind")
        if kind == "UPLOAD":
            key = _safe_key(str(media.source.get("key") or ""))
            return self._extract(
                self._presigned_url(key),
                dest,
                media,
                seek_sec=media.start_sec,
            )

        if kind in ("YOUTUBE", "TWITCH"):
            if not self._allow_url_sources:
                raise worker.DependencyUnavailable(
                    "URL sources are disabled; set WORKER_ALLOW_URL_SOURCES=1 "
                    "only after the URL-ingestion approval"
                )
            return self._read_url(str(media.source.get("url") or ""), dest, media)

        raise worker.DependencyUnavailable(f"unsupported source kind: {kind!r}")

    def _read_url(
        self, url: str, dest: Path, media: worker.MediaRange
    ) -> worker.MediaBundle:
        if url == "":
            raise worker.DependencyUnavailable("URL source has no url")
        template = str(dest / "source.%(ext)s")
        self._run(
            [
                "yt-dlp",
                "--no-playlist",
                "--no-warnings",
                "--download-sections",
                f"*{media.start_sec:.3f}-{media.end_sec:.3f}",
                "-f",
                "bestvideo[height<=480]+bestaudio/best",
                "--merge-output-format",
                "mp4",
                "-o",
                template,
                url,
            ],
            self._timeout,
        )
        candidates = sorted(
            (path for path in dest.glob("source.*") if path.is_file()),
            key=lambda path: path.stat().st_size,
            reverse=True,
        )
        if not candidates:
            raise worker.DependencyUnavailable(
                "yt-dlp produced no file for the requested range"
            )
        return self._extract(candidates[0], dest, media, seek_sec=0.0)

    def _extract(
        self,
        source: str,
        dest: Path,
        media: worker.MediaRange,
        *,
        seek_sec: float,
    ) -> worker.MediaBundle:
        audio_path = dest / "audio.wav"
        start = f"{seek_sec:.3f}"
        duration = f"{media.duration_sec:.3f}"

        self._run(
            [
                self._ffmpeg,
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                # Input seeking: ffmpeg asks for the range instead of the object.
                "-ss",
                start,
                "-i",
                source,
                "-t",
                duration,
                "-vn",
                "-ac",
                str(AUDIO_CHANNELS),
                "-ar",
                str(AUDIO_SAMPLE_RATE),
                "-c:a",
                "pcm_s16le",
                "-y",
                str(audio_path),
            ],
            self._timeout,
        )

        if not audio_path.exists() or audio_path.stat().st_size <= 0:
            raise worker.DependencyUnavailable(
                "ffmpeg produced no audio for the requested range"
            )

        proof = self._probe(audio_path)
        verified, reasons = verify_audio(proof, media.duration_sec)
        if not verified:
            raise worker.DependencyUnavailable(
                "extracted audio failed verification: " + "; ".join(reasons)
            )

        video_path: Path | None = None
        if self._extract_video:
            candidate = dest / "video.mp4"
            try:
                self._run(
                    [
                        self._ffmpeg,
                        "-nostdin",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-ss",
                        start,
                        "-i",
                        source,
                        "-t",
                        duration,
                        "-an",
                        "-vf",
                        "scale=320:-2",
                        "-r",
                        "10",
                        "-c:v",
                        "libx264",
                        "-preset",
                        "ultrafast",
                        "-y",
                        str(candidate),
                    ],
                    self._timeout,
                )
            except Exception:
                # Audio-only sources are valid, and so is a video extraction
                # timeout. Scene detection then reports no cuts while loudness
                # still produces a complete observations object.
                candidate = None
            if (
                candidate is not None
                and candidate.exists()
                and candidate.stat().st_size > 0
            ):
                video_path = candidate

        return worker.MediaBundle(audio_path=audio_path, video_path=video_path)


# --------------------------------------------------------------------------- #
# Artifact upload                                                               #
# --------------------------------------------------------------------------- #


class S3ArtifactUploader:
    """Upload then verify the stored byte count before the run can complete."""

    available = True

    def __init__(
        self,
        config: S3Config,
        *,
        client: Any | None = None,
        verify_uploads: bool = True,
    ) -> None:
        self.config = config
        self._client = client
        self._verify_uploads = verify_uploads

    def _s3(self) -> Any:
        if self._client is None:
            self._client = create_s3_client(self.config)
        return self._client

    def _verify(self, key: str, expected_bytes: int) -> None:
        if not self._verify_uploads:
            return
        head = self._s3().head_object(Bucket=self.config.bucket, Key=key)
        actual = int(head.get("ContentLength", -1))
        if actual != expected_bytes:
            raise worker.DependencyUnavailable(
                f"upload verification failed for {key}: expected "
                f"{expected_bytes} bytes, got {actual}"
            )

    def upload_file(self, local_path: Path, key: str) -> None:
        _safe_key(key)
        path = Path(local_path)
        size = path.stat().st_size
        self._s3().upload_file(str(path), self.config.bucket, key)
        self._verify(key, size)

    def upload_json(self, payload: dict[str, Any], key: str) -> None:
        _safe_key(key)
        body = json.dumps(
            payload, ensure_ascii=False, separators=(",", ":")
        ).encode("utf-8")
        self._s3().put_object(
            Bucket=self.config.bucket,
            Key=key,
            Body=body,
            ContentType="application/json",
        )
        self._verify(key, len(body))

    def delete(self, key: str) -> None:
        """Best-effort cleanup for a partially uploaded run."""

        _safe_key(key)
        self._s3().delete_object(Bucket=self.config.bucket, Key=key)


# --------------------------------------------------------------------------- #
# Scene and loudness observations                                               #
# --------------------------------------------------------------------------- #


def _dedupe_cuts(
    cuts: Sequence[float], *, start_sec: float, end_sec: float
) -> list[float]:
    unique = {
        worker.round3(float(cut))
        for cut in cuts
        if _finite(cut) is not None
        and start_sec - RANGE_TOLERANCE_SEC
        <= float(cut)
        <= end_sec + RANGE_TOLERANCE_SEC
    }
    return sorted(unique)


def detect_scene_cuts(
    video_path: Path, *, start_sec: float, end_sec: float
) -> list[float]:
    """PySceneDetect cuts converted to global seconds, deduplicated."""

    from scenedetect import ContentDetector, detect  # type: ignore

    scenes = detect(
        str(video_path),
        ContentDetector(
            threshold=SCENE_THRESHOLD,
            min_scene_len=SCENE_MIN_LEN_FRAMES,
        ),
        show_progress=False,
    )
    cuts: list[float] = []
    # The first scene starts at the beginning of the chunk; it is not a cut.
    for scene in scenes[1:]:
        cut = scene[0]
        seconds = (
            cut.get_seconds()
            if hasattr(cut, "get_seconds")
            else float(cut)
        )
        cuts.append(start_sec + float(seconds))
    return _dedupe_cuts(cuts, start_sec=start_sec, end_sec=end_sec)


def compute_loudness(
    audio_path: Path,
    *,
    start_sec: float,
    window_sec: float = LOUDNESS_WINDOW_SEC,
    floor_dbfs: float = AUDIO_FLOOR_DBFS,
) -> list[dict[str, Any]]:
    """RMS in dBFS over short windows, in global seconds.

    The WAV is the worker's own mono/16 kHz/pcm_s16le extract. Reading it with
    the standard library keeps this stage testable without numpy.
    """

    with wave.open(str(audio_path), "rb") as handle:
        if handle.getnchannels() != AUDIO_CHANNELS:
            raise worker.DependencyUnavailable("loudness requires mono audio")
        if handle.getsampwidth() != AUDIO_SAMPLE_WIDTH:
            raise worker.DependencyUnavailable("loudness requires 16-bit PCM")
        rate = handle.getframerate()
        if rate <= 0:
            raise worker.DependencyUnavailable("loudness found an invalid sample rate")
        frames = handle.readframes(handle.getnframes())

    samples = array("h")
    samples.frombytes(frames)
    if sys.byteorder != "little":
        samples.byteswap()

    window = max(1, int(rate * window_sec))
    out: list[dict[str, Any]] = []
    for offset in range(0, len(samples), window):
        block = samples[offset : offset + window]
        if not block:
            continue
        rms = math.sqrt(sum(int(value) * int(value) for value in block) / len(block))
        if rms <= 0:
            dbfs = floor_dbfs
        else:
            dbfs = 20.0 * math.log10(rms / 32768.0)
        dbfs = max(floor_dbfs, min(0.0, dbfs))
        # The window midpoint is the sample's instant.
        at_sec = start_sec + (offset + len(block) / 2.0) / rate
        out.append(
            {
                "atSec": worker.round3(at_sec),
                "rmsDbfs": worker.round3(dbfs),
            }
        )
    return out


class ChunkObservationExtractor:
    """Raw evidence only: scene cuts, loudness, no ranking decisions."""

    available = True

    def __init__(
        self,
        *,
        scene_detector: Callable[..., list[float]] | None = None,
        loudness: Callable[..., list[dict[str, Any]]] | None = None,
    ) -> None:
        self._scene_detector = scene_detector or detect_scene_cuts
        self._loudness = loudness or compute_loudness

    def extract(
        self,
        media_path: Path,
        *,
        start_sec: float,
        end_sec: float,
        chunk_id: str,
        video_path: Path | None = None,
    ) -> dict[str, Any]:
        scene_cuts: list[float] = []
        if video_path is not None:
            try:
                scene_cuts = self._scene_detector(
                    video_path, start_sec=start_sec, end_sec=end_sec
                )
            except Exception:
                # Scene extraction is advisory. A failure must not discard a
                # paid transcription; loudness still makes the object valid.
                scene_cuts = []

        loudness = self._loudness(media_path, start_sec=start_sec)
        return {
            "chunkId": chunk_id,
            "sceneCuts": _dedupe_cuts(
                scene_cuts, start_sec=start_sec, end_sec=end_sec
            ),
            "loudness": loudness,
        }


# --------------------------------------------------------------------------- #
# WhisperX transcription                                                        #
# --------------------------------------------------------------------------- #


class WhisperXTranscriber:
    """The pinned WhisperX stack, loaded once per container by ``@modal.enter``.

    ``backend`` and ``probe`` are injectable so the word extraction, fallback
    and verification rules can be tested without torch or a GPU.
    """

    def __init__(
        self,
        model_id: str | None = None,
        *,
        device: str = "cuda",
        compute_type: str = "float16",
        batch_size: int = 16,
        language: str = "en",
        backend: Any | None = None,
        probe: Callable[[Path], dict[str, Any]] | None = None,
    ) -> None:
        self.model_id = model_id or os.environ.get("ASR_MODEL", "large-v2")
        self.device = device
        self.compute_type = compute_type
        self.batch_size = batch_size
        self.language = language
        self.available = False
        self._backend = backend
        self._model: Any | None = None
        self._align_model: Any | None = None
        self._metadata: Any | None = None
        self._probe = probe or probe_audio

    def _module(self) -> Any:
        if self._backend is not None:
            return self._backend
        import whisperx  # type: ignore

        return whisperx

    def load(self) -> None:
        backend = self._module()
        self._model = backend.load_model(
            self.model_id, device=self.device, compute_type=self.compute_type
        )
        self._align_model, self._metadata = backend.load_align_model(
            language_code=self.language, device=self.device
        )
        self.available = True

    @staticmethod
    def _words(aligned: Mapping[str, Any]) -> list[dict[str, Any]]:
        words: list[dict[str, Any]] = []
        word_segments = aligned.get("word_segments")
        if isinstance(word_segments, list):
            for item in word_segments:
                if not isinstance(item, Mapping):
                    continue
                if "start" not in item or "end" not in item:
                    continue
                word = item.get("word")
                if not isinstance(word, str) or word.strip() == "":
                    continue
                start = _finite(item.get("start"))
                end = _finite(item.get("end"))
                if start is None or end is None:
                    continue
                start = max(0.0, start)
                end = max(start, end)
                words.append({"word": word, "start": start, "end": end})

        if not words:
            # Fall back to sentence-level segments exactly as the legacy app did.
            segments = aligned.get("segments")
            if isinstance(segments, list):
                for segment in segments:
                    if not isinstance(segment, Mapping):
                        continue
                    start = _finite(segment.get("start"))
                    end = _finite(segment.get("end"))
                    text = segment.get("text")
                    if start is None or end is None or not isinstance(text, str):
                        continue
                    if text.strip() == "" or end <= start:
                        continue
                    words.append({"word": text, "start": start, "end": end})
        return words

    def transcribe(
        self,
        audio_path: Path,
        *,
        source_id: str,
        chunk_id: str,
        start_sec: float,
        end_sec: float,
    ) -> dict[str, Any]:
        if self._model is None or self._align_model is None:
            self.load()

        backend = self._module()
        audio = backend.load_audio(str(audio_path))
        result = self._model.transcribe(audio, batch_size=self.batch_size)
        aligned = backend.align(
            result["segments"],
            self._align_model,
            self._metadata,
            audio,
            device=self.device,
            return_char_alignments=False,
        )

        proof = self._probe(Path(audio_path))
        duration = _finite(proof.get("durationSec"))
        if duration is None or duration <= 0:
            raise worker.DependencyUnavailable(
                "the transcriber could not measure the extracted audio duration"
            )
        verified, reasons = verify_audio(proof, end_sec - start_sec)

        return {
            "model": self.model_id,
            "audioDurationSec": duration,
            "verified": verified,
            "verificationReasons": reasons,
            "words": self._words(aligned),
        }


# --------------------------------------------------------------------------- #
# Dependency wiring                                                             #
# --------------------------------------------------------------------------- #


def describe_configuration(
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Non-secret configuration diagnostics for a worker container.

    Reports presence only. The readiness flag stays false until the stages are
    measured or explicitly attested; this object explains *which variable* is
    missing so preflight does not have to guess.
    """

    source = os.environ if env is None else env
    bucket = (source.get("S3_BUCKET_NAME") or "").strip()
    access_key = (source.get("AWS_ACCESS_KEY_ID") or "").strip()
    secret_key = (source.get("AWS_SECRET_ACCESS_KEY") or "").strip()
    token = (
        source.get("WORKER_AUTH_TOKEN") or source.get("AUTH_TOKEN") or ""
    ).strip()
    missing = []
    if bucket == "":
        missing.append("S3_BUCKET_NAME")
    if access_key == "":
        missing.append("AWS_ACCESS_KEY_ID")
    if secret_key == "":
        missing.append("AWS_SECRET_ACCESS_KEY")
    if token == "":
        missing.append("WORKER_AUTH_TOKEN|AUTH_TOKEN")
    return {
        "s3BucketConfigured": bucket != "",
        "s3CredentialsConfigured": access_key != "" and secret_key != "",
        "s3EndpointConfigured": bool(
            (source.get("S3_ENDPOINT") or "").strip()
        ),
        "authTokenConfigured": token != "",
        "asrModel": (source.get("ASR_MODEL") or "large-v2").strip(),
        "gpu": (source.get("WORKER_GPU") or worker.DEFAULT_GPU).strip(),
        "urlSourcesAllowed": source.get(URL_SOURCES_ENV) == "1",
        "missing": missing,
    }


def build_web_deps(
    *,
    runs: worker.RunStore,
    dispatch: Callable[[str, worker.ScanRequest], None],
    env: Mapping[str, str] | None = None,
) -> worker.WorkerDeps:
    """CPU web container deps.

    The web container cannot load WhisperX or measure S3, so it does not claim
    those stages by itself. ``WORKER_PIPELINE_READY=1`` is an operator
    attestation that the matching GPU image is deployed **and** has passed the
    checklist. Without it health reports ``ready: false`` and the Node preflight
    refuses dispatch.
    """

    source = os.environ if env is None else env
    declared = None
    if source.get("WORKER_PIPELINE_READY") == "1":
        declared = {stage: True for stage in worker.PIPELINE_STAGES}

    return worker.WorkerDeps(
        runs=runs,
        media=worker.UnavailableMediaReader(),
        transcriber=worker.UnavailableTranscriber(),
        observations=worker.UnavailableObservationExtractor(),
        uploader=worker.UnavailableUploader(),
        dispatch=dispatch,
        gpu=source.get("WORKER_GPU", worker.DEFAULT_GPU),
        build_id=(source.get("WORKER_BUILD_ID") or "").strip() or None,
        model_id=(source.get("ASR_MODEL") or "").strip() or None,
        volume_warm=source.get("WORKER_VOLUME_WARM") == "1",
        pipeline=declared,
        required_stages=worker.PIPELINE_STAGES,
        configuration=describe_configuration(source),
    )


def build_gpu_deps(
    *,
    runs: worker.RunStore,
    transcriber: worker.Transcriber,
    config: S3Config | None = None,
    client: Any | None = None,
    env: Mapping[str, str] | None = None,
) -> worker.WorkerDeps:
    """GPU container deps: every stage is real, so readiness is measured."""

    source = os.environ if env is None else env
    resolved = config or S3Config.from_env(source)
    s3 = client or create_s3_client(resolved, env=source)
    media = SourceMediaReader(
        resolved,
        client=s3,
        allow_url_sources=source.get(URL_SOURCES_ENV) == "1",
    )
    uploader = S3ArtifactUploader(resolved, client=s3)
    observations = ChunkObservationExtractor()

    # No ``pipeline`` override: the GPU container measures each stage from the
    # injected implementations, so health reports ``pipelineSource: "measured"``.
    return worker.WorkerDeps(
        runs=runs,
        media=media,
        transcriber=transcriber,
        observations=observations,
        uploader=uploader,
        gpu=source.get("WORKER_GPU", worker.DEFAULT_GPU),
        build_id=(source.get("WORKER_BUILD_ID") or "").strip() or None,
        model_id=getattr(transcriber, "model_id", None),
        volume_warm=True,
        required_stages=worker.PIPELINE_STAGES,
        configuration=describe_configuration(source),
    )
