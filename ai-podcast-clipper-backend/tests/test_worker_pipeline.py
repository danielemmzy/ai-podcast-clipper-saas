"""Tests for the real pipeline stages, with every external effect injected.

Nothing here needs boto3, ffmpeg, scenedetect, torch or a GPU. The real library
integration is exercised only by the deployment checklist.
"""

from __future__ import annotations

import json
import sys
import tempfile
import types
import unittest
import wave
from pathlib import Path
from unittest import mock

import chunk_worker as worker
import worker_pipeline as pipeline


class FakeS3:
    def __init__(self) -> None:
        self.presigned: list[tuple] = []
        self.objects: dict[str, bytes] = {}
        self.heads: list[str] = []
        self.deleted: list[str] = []

    def generate_presigned_url(self, operation, Params, ExpiresIn):
        self.presigned.append((operation, Params, ExpiresIn))
        return "https://signed.example/object?X-Amz-Signature=secret"

    def upload_file(self, local, bucket, key):
        self.objects[key] = Path(local).read_bytes()

    def put_object(self, Bucket, Key, Body, ContentType=None):
        self.objects[Key] = bytes(Body)

    def head_object(self, Bucket, Key):
        self.heads.append(Key)
        if Key not in self.objects:
            raise KeyError(Key)
        return {"ContentLength": len(self.objects[Key])}

    def delete_object(self, Bucket, Key):
        self.deleted.append(Key)
        self.objects.pop(Key, None)


class FakeRunner:
    """Writes the output path ffmpeg was given and records the argv."""

    def __init__(self) -> None:
        self.calls: list[list[str]] = []
        self.fail_video = False

    def __call__(self, args, timeout):
        call = list(args)
        self.calls.append(call)
        if call[0] == "yt-dlp":
            template = call[call.index("-o") + 1]
            Path(template.replace("%(ext)s", "mp4")).write_bytes(b"VIDEO")
            return ""
        if call[0] == "ffprobe":
            return json.dumps(
                {
                    "streams": [
                        {
                            "codec_type": "audio",
                            "codec_name": "pcm_s16le",
                            "sample_rate": "16000",
                            "channels": 1,
                        }
                    ],
                    "format": {"duration": "60.0", "format_name": "wav"},
                }
            )
        if "-an" in call and self.fail_video:
            raise worker.DependencyUnavailable("no video stream")
        output = Path(call[-1])
        output.write_bytes(b"RIFF" if output.suffix == ".wav" else b"VIDEO")
        return ""


GOOD_PROBE = {
    "hasAudio": True,
    "durationSec": 60.0,
    "sampleRate": 16000,
    "channels": 1,
    "codecName": "pcm_s16le",
    "formatName": "wav",
}


def media_range(source=None, start=600.0, end=660.0):
    return worker.MediaRange(
        source=source or {"kind": "UPLOAD", "key": "sources/source-1/original"},
        start_sec=start,
        end_sec=end,
    )


class S3ConfigTests(unittest.TestCase):
    def test_missing_bucket_is_a_readiness_refusal_not_a_guess(self):
        with self.assertRaises(worker.DependencyUnavailable):
            pipeline.S3Config.from_env({})

    def test_reads_the_approved_environment(self):
        config = pipeline.S3Config.from_env(
            {
                "S3_BUCKET_NAME": "bucket",
                "S3_ENDPOINT": "https://s3.example",
                "AWS_REGION": "us-east-005",
            }
        )
        self.assertEqual(config.bucket, "bucket")
        self.assertEqual(config.endpoint, "https://s3.example")
        self.assertEqual(config.region, "us-east-005")


class MediaReaderTests(unittest.TestCase):
    def _reader(self, *, s3=None, run=None, probe=None, allow_url=False):
        return pipeline.SourceMediaReader(
            pipeline.S3Config(bucket="bucket"),
            client=s3 or FakeS3(),
            run=run or FakeRunner(),
            probe=probe or (lambda path: dict(GOOD_PROBE)),
            allow_url_sources=allow_url,
        )

    def test_upload_is_read_through_a_presigned_range_request(self):
        s3 = FakeS3()
        runner = FakeRunner()
        reader = self._reader(s3=s3, run=runner)

        with tempfile.TemporaryDirectory() as tmp:
            bundle = reader.read_range(media_range(), Path(tmp))

            self.assertTrue(bundle.audio_path.exists())
            self.assertIsNotNone(bundle.video_path)

        self.assertEqual(
            s3.presigned[0][1],
            {"Bucket": "bucket", "Key": "sources/source-1/original"},
        )
        self.assertEqual(s3.presigned[0][0], "get_object")
        self.assertLessEqual(s3.presigned[0][2], 300)

        audio_call = next(
            call for call in runner.calls if call[-1].endswith("audio.wav")
        )
        self.assertIn("-ss", audio_call)
        self.assertEqual(audio_call[audio_call.index("-ss") + 1], "600.000")
        self.assertIn("-t", audio_call)
        self.assertEqual(audio_call[audio_call.index("-t") + 1], "60.000")
        self.assertTrue(
            any(
                arg.startswith("https://signed.example/object")
                for arg in audio_call
            )
        )
        self.assertIn("-ac", audio_call)
        self.assertIn("16000", audio_call)
        self.assertIn("pcm_s16le", audio_call)

    def test_a_short_segment_is_refused_before_transcription(self):
        reader = self._reader(
            probe=lambda path: {**GOOD_PROBE, "durationSec": 3.0}
        )
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(worker.DependencyUnavailable) as caught:
                reader.read_range(media_range(), Path(tmp))
        self.assertIn("failed verification", str(caught.exception))

    def test_audio_only_sources_still_produce_a_bundle(self):
        runner = FakeRunner()
        runner.fail_video = True
        reader = self._reader(run=runner)
        with tempfile.TemporaryDirectory() as tmp:
            bundle = reader.read_range(media_range(), Path(tmp))
        self.assertIsNotNone(bundle.audio_path)
        self.assertIsNone(bundle.video_path)

    def test_url_sources_are_gated(self):
        reader = self._reader(allow_url=False)
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(worker.DependencyUnavailable):
                reader.read_range(
                    media_range(
                        source={
                            "kind": "YOUTUBE",
                            "url": "https://www.youtube.com/watch?v=abc",
                        }
                    ),
                    Path(tmp),
                )

    def test_the_enabled_url_path_downloads_only_the_section(self):
        runner = FakeRunner()
        reader = self._reader(run=runner, allow_url=True)
        with tempfile.TemporaryDirectory() as tmp:
            bundle = reader.read_range(
                media_range(
                    source={
                        "kind": "YOUTUBE",
                        "url": "https://www.youtube.com/watch?v=abc",
                    }
                ),
                Path(tmp),
            )
            self.assertTrue(bundle.audio_path.exists())

        ytdlp = next(call for call in runner.calls if call[0] == "yt-dlp")
        self.assertIn("--download-sections", ytdlp)
        self.assertIn("*600.000-660.000", ytdlp)

    def test_a_range_longer_than_the_limit_is_refused(self):
        reader = self._reader()
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(worker.DependencyUnavailable):
                reader.read_range(
                    media_range(start=0, end=worker.MAX_CHUNK_SEC + 1), Path(tmp)
                )


class ProbeTests(unittest.TestCase):
    def test_probe_reads_the_audio_stream_and_duration(self):
        runner = FakeRunner()
        probe = pipeline.probe_audio(Path("audio.wav"), run=runner)
        self.assertTrue(probe["hasAudio"])
        self.assertEqual(probe["durationSec"], 60.0)
        self.assertEqual(probe["sampleRate"], 16000)
        self.assertEqual(probe["channels"], 1)
        self.assertEqual(probe["codecName"], "pcm_s16le")

    def test_verify_audio_names_every_problem(self):
        ok, reasons = pipeline.verify_audio(GOOD_PROBE, 60.0)
        self.assertTrue(ok)
        self.assertEqual(reasons, [])

        ok, reasons = pipeline.verify_audio(
            {
                "hasAudio": True,
                "durationSec": 10.0,
                "sampleRate": 44100,
                "channels": 2,
                "codecName": "mp3",
            },
            60.0,
        )
        self.assertFalse(ok)
        self.assertEqual(len(reasons), 4)


class LoudnessTests(unittest.TestCase):
    def _write_wav(self, path: Path, samples: list[int], rate: int = 16000):
        with wave.open(str(path), "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(rate)
            handle.writeframes(b"".join(int(value).to_bytes(2, "little", signed=True) for value in samples))

    def test_silence_is_the_floor(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "silence.wav"
            # One second at 16 kHz is two 0.5 s windows.
            self._write_wav(path, [0] * 16000)
            samples = pipeline.compute_loudness(path, start_sec=600.0)
        self.assertEqual(len(samples), 2)
        self.assertTrue(all(sample["rmsDbfs"] == -60.0 for sample in samples))
        self.assertEqual(samples[0]["atSec"], 600.25)

    def test_full_scale_is_zero_dbfs(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "loud.wav"
            self._write_wav(path, [32767] * 8000)
            samples = pipeline.compute_loudness(path, start_sec=0.0)
        self.assertTrue(all(sample["rmsDbfs"] == 0.0 for sample in samples))

    def test_rms_peak_is_normalised_not_dbfs(self):
        self.assertEqual(pipeline.rms_peak_normalised([]), 0.0)
        self.assertEqual(
            pipeline.rms_peak_normalised([{"rmsDbfs": -60.0}]), 0.0
        )
        self.assertEqual(pipeline.rms_peak_normalised([{"rmsDbfs": 0.0}]), 1.0)
        self.assertEqual(
            pipeline.rms_peak_normalised([{"rmsDbfs": -18.5}]), 0.692
        )


class SceneTests(unittest.TestCase):
    def test_global_cuts_are_deduplicated(self):
        class Cut:
            def __init__(self, seconds):
                self.seconds = seconds

            def get_seconds(self):
                return self.seconds

        fake = types.ModuleType("scenedetect")
        fake.ContentDetector = lambda **kwargs: kwargs
        fake.detect = lambda path, detector, show_progress=False: [
            (Cut(0.0), None),
            (Cut(1.5), None),
            (Cut(1.5004), None),
            (Cut(20.0), None),
        ]

        with mock.patch.dict(sys.modules, {"scenedetect": fake}):
            cuts = pipeline.detect_scene_cuts(
                Path("video.mp4"), start_sec=600.0, end_sec=660.0
            )

        self.assertEqual(cuts, [601.5, 620.0])

    def test_the_extractor_returns_the_contract_shape(self):
        extractor = pipeline.ChunkObservationExtractor(
            scene_detector=lambda *args, **kwargs: [601.0, 605.0],
            loudness=lambda *args, **kwargs: [
                {"atSec": 601.0, "rmsDbfs": -20.0}
            ],
        )
        observations = extractor.extract(
            Path("audio.wav"),
            start_sec=600.0,
            end_sec=660.0,
            chunk_id="chunk-1",
            video_path=Path("video.mp4"),
        )
        self.assertEqual(observations["chunkId"], "chunk-1")
        self.assertEqual(observations["sceneCuts"], [601.0, 605.0])
        self.assertEqual(observations["loudness"][0]["rmsDbfs"], -20.0)
        self.assertEqual(
            worker.observations_problems(
                observations,
                chunk_id="chunk-1",
                start_sec=600.0,
                end_sec=660.0,
            ),
            [],
        )

    def test_scene_failure_does_not_discard_loudness(self):
        def explode(*args, **kwargs):
            raise RuntimeError("detector unavailable")

        extractor = pipeline.ChunkObservationExtractor(
            scene_detector=explode,
            loudness=lambda *args, **kwargs: [
                {"atSec": 601.0, "rmsDbfs": -20.0}
            ],
        )
        observations = extractor.extract(
            Path("audio.wav"),
            start_sec=600.0,
            end_sec=660.0,
            chunk_id="chunk-1",
            video_path=Path("video.mp4"),
        )
        self.assertEqual(observations["sceneCuts"], [])
        self.assertEqual(len(observations["loudness"]), 1)


class UploadTests(unittest.TestCase):
    def _uploader(self, s3):
        return pipeline.S3ArtifactUploader(
            pipeline.S3Config(bucket="bucket"), client=s3
        )

    def test_a_file_is_verified_by_stored_length(self):
        s3 = FakeS3()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "audio.wav"
            path.write_bytes(b"RIFF" + b"\0" * 10)
            self._uploader(s3).upload_file(path, "sources/source-1/chunks/c/audio.wav")
        self.assertEqual(
            s3.objects["sources/source-1/chunks/c/audio.wav"],
            b"RIFF" + b"\0" * 10,
        )
        self.assertIn("sources/source-1/chunks/c/audio.wav", s3.heads)

    def test_a_length_mismatch_is_a_failed_upload(self):
        class BadHead(FakeS3):
            def head_object(self, Bucket, Key):
                return {"ContentLength": 1}

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "audio.wav"
            path.write_bytes(b"RIFF")
            with self.assertRaises(worker.DependencyUnavailable):
                self._uploader(BadHead()).upload_file(path, "sources/a/audio.wav")

    def test_json_is_uploaded_as_compact_utf8_and_verified(self):
        s3 = FakeS3()
        self._uploader(s3).upload_json(
            {"chunkId": "c", "text": "héllo"},
            "transcripts/source-1/c.json",
        )
        stored = s3.objects["transcripts/source-1/c.json"]
        self.assertEqual(
            stored, json.dumps({"chunkId": "c", "text": "héllo"}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        )
        self.assertEqual(json.loads(stored)["text"], "héllo")

    def test_delete_is_best_effort_cleanup(self):
        s3 = FakeS3()
        s3.objects["sources/a/audio.wav"] = b"x"
        self._uploader(s3).delete("sources/a/audio.wav")
        self.assertIn("sources/a/audio.wav", s3.deleted)
        self.assertNotIn("sources/a/audio.wav", s3.objects)


class TranscriberTests(unittest.TestCase):
    class Backend:
        def __init__(self, aligned):
            self.aligned = aligned
            self.load_args = None
            self.transcribe_args = None

        def load_model(self, model_id, device, compute_type):
            self.load_args = (model_id, device, compute_type)
            return self

        def load_align_model(self, language_code, device):
            return ("align", language_code)

        def load_audio(self, path):
            return "audio-array"

        def transcribe(self, audio, batch_size):
            self.transcribe_args = (audio, batch_size)
            return {"segments": [{"start": 0, "end": 1, "text": "segment"}]}

        def align(self, segments, align_model, metadata, audio, device, return_char_alignments):
            return self.aligned

    def _transcriber(self, aligned, probe=None):
        backend = self.Backend(aligned)
        return (
            pipeline.WhisperXTranscriber(
                "large-v2",
                backend=backend,
                probe=probe or (lambda path: dict(GOOD_PROBE)),
            ),
            backend,
        )

    def test_word_segments_become_chunk_local_words(self):
        transcriber, backend = self._transcriber(
            {
                "word_segments": [
                    {"word": "Hello", "start": -0.01, "end": 0.4},
                    {"word": "world", "start": 0.4, "end": 0.9},
                    {"word": "unaligned"},
                ]
            }
        )
        transcriber.load()
        result = transcriber.transcribe(
            Path("audio.wav"),
            source_id="source-1",
            chunk_id="chunk-1",
            start_sec=600.0,
            end_sec=660.0,
        )
        self.assertEqual(
            result["words"],
            [
                {"word": "Hello", "start": 0.0, "end": 0.4},
                {"word": "world", "start": 0.4, "end": 0.9},
            ],
        )
        self.assertTrue(result["verified"])
        self.assertEqual(result["model"], "large-v2")
        self.assertEqual(backend.load_args, ("large-v2", "cuda", "float16"))
        self.assertEqual(backend.transcribe_args, ("audio-array", 16))

    def test_alignment_falls_back_to_segments(self):
        transcriber, _ = self._transcriber(
            {
                "word_segments": [],
                "segments": [{"start": 0.0, "end": 1.0, "text": "a sentence"}],
            }
        )
        transcriber.load()
        result = transcriber.transcribe(
            Path("audio.wav"),
            source_id="source-1",
            chunk_id="chunk-1",
            start_sec=0.0,
            end_sec=60.0,
        )
        self.assertEqual(
            result["words"],
            [{"word": "a sentence", "start": 0.0, "end": 1.0}],
        )

    def test_a_wrong_duration_is_reported_as_unverified(self):
        transcriber, _ = self._transcriber(
            {"word_segments": [{"word": "hi", "start": 0.0, "end": 0.2}]},
            probe=lambda path: {**GOOD_PROBE, "durationSec": 12.0},
        )
        transcriber.load()
        result = transcriber.transcribe(
            Path("audio.wav"),
            source_id="source-1",
            chunk_id="chunk-1",
            start_sec=0.0,
            end_sec=60.0,
        )
        self.assertFalse(result["verified"])
        self.assertTrue(result["verificationReasons"])


class WiringTests(unittest.TestCase):
    def test_web_deps_are_not_ready_without_the_attestation(self):
        deps = pipeline.build_web_deps(
            runs=worker.MemoryRunStore(),
            dispatch=lambda run_id, request: None,
            env={},
        )
        health = worker.build_health(deps)
        self.assertFalse(health["ready"])
        self.assertFalse(health["asrRemote"])
        self.assertEqual(health["pipelineSource"], "measured")
        self.assertEqual(
            health["configProblems"],
            [
                "S3_BUCKET_NAME",
                "AWS_ACCESS_KEY_ID",
                "AWS_SECRET_ACCESS_KEY",
                "WORKER_AUTH_TOKEN|AUTH_TOKEN",
            ],
        )

    def test_configuration_diagnostics_never_expose_values(self):
        env = {
            "S3_BUCKET_NAME": "bucket",
            "AWS_ACCESS_KEY_ID": "key-id",
            "AWS_SECRET_ACCESS_KEY": "super-secret-value",
            "AUTH_TOKEN": "worker-token-value",
            "ASR_MODEL": "large-v2",
            "WORKER_GPU": "T4",
        }
        config = pipeline.describe_configuration(env)
        self.assertTrue(config["s3BucketConfigured"])
        self.assertTrue(config["s3CredentialsConfigured"])
        self.assertTrue(config["authTokenConfigured"])
        self.assertEqual(config["missing"], [])
        self.assertNotIn("super-secret-value", json.dumps(config))
        self.assertNotIn("worker-token-value", json.dumps(config))

    def test_full_config_without_attestation_keeps_web_stages_unready(self):
        env = {
            "S3_BUCKET_NAME": "bucket",
            "AWS_ACCESS_KEY_ID": "key-id",
            "AWS_SECRET_ACCESS_KEY": "secret",
            "AUTH_TOKEN": "token-value",
            "S3_ENDPOINT": "https://s3.example.test",
            "WORKER_BUILD_ID": "build-42",
        }
        deps = pipeline.build_web_deps(
            runs=worker.MemoryRunStore(),
            dispatch=lambda run_id, request: None,
            env=env,
        )
        health = worker.build_health(deps)
        self.assertEqual(health["configProblems"], [])
        self.assertTrue(health["configuration"]["s3CredentialsConfigured"])
        self.assertFalse(health["ready"])
        self.assertEqual(
            health["pipeline"],
            {
                "media": False,
                "asr": False,
                "observations": False,
                "upload": False,
            },
        )

    def test_web_deps_attest_readiness_only_when_flagged(self):
        deps = pipeline.build_web_deps(
            runs=worker.MemoryRunStore(),
            dispatch=lambda run_id, request: None,
            env={
                "WORKER_PIPELINE_READY": "1",
                "WORKER_BUILD_ID": "build-42",
                "ASR_MODEL": "large-v2",
                "WORKER_GPU": "T4",
            },
        )
        health = worker.build_health(deps)
        self.assertTrue(health["ready"])
        self.assertTrue(health["asrRemote"])
        self.assertEqual(health["pipelineSource"], "declared")
        self.assertEqual(health["buildId"], "build-42")
        self.assertEqual(health["modelId"], "large-v2")
        self.assertEqual(deps.gpu, "T4")

    def test_gpu_deps_measure_every_real_stage(self):
        class LoadedTranscriber:
            available = True
            model_id = "large-v2"

        deps = pipeline.build_gpu_deps(
            runs=worker.MemoryRunStore(),
            transcriber=LoadedTranscriber(),
            config=pipeline.S3Config(bucket="bucket"),
            client=FakeS3(),
            env={"WORKER_GPU": "T4", "WORKER_BUILD_ID": "build-42"},
        )
        health = worker.build_health(deps)
        self.assertTrue(health["ready"])
        self.assertEqual(health["pipelineSource"], "measured")
        self.assertEqual(
            health["pipeline"],
            {"media": True, "asr": True, "observations": True, "upload": True},
        )
        self.assertEqual(deps.gpu, "T4")

    def test_an_unloaded_transcriber_keeps_gpu_deps_not_ready(self):
        class UnloadedTranscriber:
            available = False
            model_id = "large-v2"

        deps = pipeline.build_gpu_deps(
            runs=worker.MemoryRunStore(),
            transcriber=UnloadedTranscriber(),
            config=pipeline.S3Config(bucket="bucket"),
            client=FakeS3(),
            env={},
        )
        self.assertFalse(worker.build_health(deps)["ready"])


if __name__ == "__main__":
    unittest.main()
