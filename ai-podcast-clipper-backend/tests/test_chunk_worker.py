"""Tests for the chunk worker's non-GPU surface.

Run with either:

    python -m unittest discover -s tests -v
    pytest tests/test_chunk_worker.py -q

The HTTP tests are skipped when FastAPI or its test client is unavailable; the
hash, validation, idempotency and lifecycle tests use only the standard library.
"""

from __future__ import annotations

import json
import os
import unittest
from pathlib import Path
from unittest import mock

import chunk_worker as worker

FIXTURE = (
    Path(__file__).resolve().parents[2]
    / "ai-podcast-clipper-frontend"
    / "tests"
    / "fixtures"
    / "transcript-hash-golden.json"
)

CONTRACT_FIXTURE = FIXTURE.parent / "scan-contract-cases.json"


def golden() -> dict:
    with FIXTURE.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def contract_cases() -> dict:
    with CONTRACT_FIXTURE.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def valid_payload(**overrides):
    payload = {
        "sourceId": "source-abc123",
        "chunkId": "chunk-0007",
        "sectionId": "section-1",
        "source": {"kind": "UPLOAD", "key": "sources/source-abc123/original"},
        "startSec": 600,
        "endSec": 1230,
        "asr": "modal",
        "approvalId": "approval-1",
    }
    payload.update(overrides)
    return payload


class FakeClock:
    def __init__(self, start: float = 1_000.0, step: float = 0.5) -> None:
        self.value = start
        self.step = step

    def __call__(self) -> float:
        self.value += self.step
        return self.value


class RecordingSpawner:
    def __init__(self) -> None:
        self.jobs: list = []

    def __call__(self, job) -> None:
        self.jobs.append(job)


class ImmediateSpawner:
    """Runs the job inline, so an HTTP test sees a terminal run on return."""

    def __call__(self, job) -> None:
        job()


class ExplodingSpawner:
    """Models a crash after the run bindings were written but before work."""

    def __call__(self, job) -> None:
        raise RuntimeError("spawn failed")


class FakeMedia:
    available = True

    def __init__(self) -> None:
        self.calls = 0

    def read_range(self, media, dest_dir):
        self.calls += 1
        path = Path(dest_dir) / "audio.wav"
        path.write_bytes(b"RIFF")
        return path


class FakeTranscriber:
    available = True
    model_id = "large-v2"

    def __init__(self, *, cancel=None) -> None:
        self.cancel = cancel

    def transcribe(self, audio_path, **kwargs):
        if self.cancel is not None:
            self.cancel()
        return {
            "model": "large-v2",
            "audioDurationSec": 630.0,
            "verified": True,
            "words": [
                {"word": "Hello", "start": 0.1, "end": 0.4},
                {"word": "world", "start": 0.4, "end": 0.9},
            ],
        }


class FakeObservations:
    available = True

    def __init__(self) -> None:
        self.calls: list[dict] = []

    def extract(
        self,
        media_path,
        *,
        start_sec,
        end_sec,
        chunk_id,
        video_path=None,
    ):
        self.calls.append(
            {
                "media_path": media_path,
                "start_sec": start_sec,
                "end_sec": end_sec,
                "chunk_id": chunk_id,
                "video_path": video_path,
            }
        )
        return {
            "chunkId": chunk_id,
            "sceneCuts": [start_sec + 1.0, start_sec + 5.0],
            "loudness": [{"atSec": start_sec + 1.0, "rmsDbfs": -18.5}],
        }


class FakeUploader:
    available = True

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        self.json: dict[str, dict] = {}
        self.deleted: list[str] = []
        #: Optional hooks let a test fail a write or cancel during upload.
        self.fail_on: str | None = None
        self.before_upload = None

    def upload_file(self, local_path, key):
        if self.before_upload is not None:
            self.before_upload(key)
        if self.fail_on == key:
            raise worker.DependencyUnavailable(f"upload failed for {key}")
        self.files[key] = Path(local_path).read_bytes()

    def upload_json(self, payload, key):
        if self.before_upload is not None:
            self.before_upload(key)
        if self.fail_on == key:
            raise worker.DependencyUnavailable(f"upload failed for {key}")
        self.json[key] = payload

    def delete(self, key):
        self.deleted.append(key)
        self.files.pop(key, None)
        self.json.pop(key, None)


class FakeDict:
    """Minimal duck-typed modal.Dict."""

    def __init__(self) -> None:
        self.data: dict = {}

    def get(self, key):
        return self.data.get(key)

    def put(self, key, value):
        self.data[key] = value

    def __contains__(self, key):
        return key in self.data


def deps(**overrides) -> worker.WorkerDeps:
    base = worker.WorkerDeps(
        runs=worker.MemoryRunStore(),
        media=FakeMedia(),
        transcriber=FakeTranscriber(),
        uploader=FakeUploader(),
        observations=None,
        wall_clock=FakeClock(step=2.0),
        monotonic=FakeClock(step=0.5),
        spawn=RecordingSpawner(),
        gpu="L40S",
        build_id="build-test",
    )
    for key, value in overrides.items():
        setattr(base, key, value)
    return base


def request(payload=None, key="chunk-0007:1") -> worker.ScanRequest:
    return worker.validate_scan_request(payload or valid_payload(), key)


# --------------------------------------------------------------------------- #
# Hash parity                                                                   #
# --------------------------------------------------------------------------- #


class TranscriptHashTests(unittest.TestCase):
    def test_matches_shared_golden_fixture(self):
        fixture = golden()
        self.assertEqual(
            worker.canonical_transcript_json(fixture["input"]),
            fixture["canonical"],
        )
        self.assertEqual(worker.transcript_hash(fixture["input"]), fixture["hash"])

    def test_round3_matches_javascript(self):
        # Math.round rounds .5 up; Python's round() would give 1.0 here.
        self.assertEqual(worker.round3(1.0005), 1.001)
        self.assertEqual(worker.round3(600.0), 600)
        self.assertIsInstance(worker.round3(600.0), int)
        self.assertEqual(worker.round3(0.1234), 0.123)

    def test_model_or_window_change_alters_hash(self):
        fixture = golden()
        self.assertNotEqual(
            worker.transcript_hash({**fixture["input"], "model": "small-int8"}),
            fixture["hash"],
        )
        self.assertNotEqual(
            worker.transcript_hash({**fixture["input"], "endSec": 1231}),
            fixture["hash"],
        )

    def test_extra_fields_and_dict_order_do_not_change_hash(self):
        # `ChunkTranscriptSchema` strips unknown fields and JSON key order is not
        # semantic; the hash must ignore both. This is the same property the Node
        # suite asserts, from the other language.
        fixture = golden()
        reordered = {
            "words": fixture["input"]["words"],
            "model": fixture["input"].get("model"),
            "endSec": fixture["input"]["endSec"],
            "startSec": fixture["input"]["startSec"],
            "sourceId": fixture["input"]["sourceId"],
            "chunkId": fixture["input"]["chunkId"],
            "extra": "ignored",
        }
        self.assertEqual(worker.transcript_hash(reordered), fixture["hash"])

    def test_a_changed_word_is_an_incompatible_hash(self):
        fixture = golden()
        tampered = dict(fixture["input"])
        tampered["words"] = [
            {"word": "different", "start": 0.0, "end": 0.5}
        ]
        self.assertNotEqual(worker.transcript_hash(tampered), fixture["hash"])


# --------------------------------------------------------------------------- #
# Node/Python wire-contract parity                                              #
# --------------------------------------------------------------------------- #


class ContractParityTests(unittest.TestCase):
    """Run the shared JSON cases both languages must agree on."""

    def test_request_cases(self):
        for case in contract_cases()["requests"]:
            with self.subTest(case=case["name"]):
                if case["valid"]:
                    parsed = worker.validate_scan_request(
                        case["payload"], case["idempotencyKey"]
                    )
                    self.assertEqual(parsed.chunk_id, case["payload"]["chunkId"])
                else:
                    with self.assertRaises(worker.RequestError):
                        worker.validate_scan_request(
                            case["payload"], case["idempotencyKey"]
                        )

    def test_result_cases(self):
        for case in contract_cases()["results"]:
            with self.subTest(case=case["name"]):
                problems = worker.scan_result_problems(case["result"])
                self.assertEqual(problems == [], case["valid"], problems)

    def test_fixture_has_both_outcomes(self):
        cases = contract_cases()
        for label in ("requests", "results"):
            values = [case["valid"] for case in cases[label]]
            self.assertIn(True, values, label)
            self.assertIn(False, values, label)


# --------------------------------------------------------------------------- #
# Validation                                                                    #
# --------------------------------------------------------------------------- #


class ValidationTests(unittest.TestCase):
    def test_accepts_an_upload_request(self):
        parsed = request()
        self.assertEqual(parsed.chunk_id, "chunk-0007")
        self.assertEqual(parsed.source, {"kind": "UPLOAD", "key": "sources/source-abc123/original"})
        self.assertEqual(parsed.section_id, "section-1")

    def test_accepts_youtube_and_twitch_hosts(self):
        for kind, url in (
            ("YOUTUBE", "https://www.youtube.com/watch?v=abc"),
            ("YOUTUBE", "https://youtu.be/abc"),
            ("TWITCH", "https://www.twitch.tv/videos/1"),
        ):
            parsed = request(valid_payload(source={"kind": kind, "url": url}))
            self.assertEqual(parsed.source["kind"], kind)

    def test_refuses_a_host_outside_the_allowlist(self):
        with self.assertRaises(worker.RequestError):
            request(
                valid_payload(
                    source={"kind": "YOUTUBE", "url": "https://evil.example/x"}
                )
            )

    def test_refuses_a_lookalike_host(self):
        with self.assertRaises(worker.RequestError):
            request(
                valid_payload(
                    source={"kind": "YOUTUBE", "url": "https://youtube.com.evil/x"}
                )
            )

    def test_refuses_key_traversal(self):
        with self.assertRaises(worker.RequestError):
            request(
                valid_payload(
                    source={"kind": "UPLOAD", "key": "sources/../../etc/passwd"}
                )
            )

    def test_refuses_a_reversed_range(self):
        with self.assertRaises(worker.RequestError):
            request(valid_payload(startSec=100, endSec=100))

    def test_refuses_an_oversized_chunk(self):
        with self.assertRaises(worker.RequestError):
            request(valid_payload(startSec=0, endSec=worker.MAX_CHUNK_SEC + 1))

    def test_refuses_a_mismatched_idempotency_key(self):
        with self.assertRaises(worker.RequestError):
            request(valid_payload(), key="other-chunk:1")

    def test_refuses_a_malformed_idempotency_key(self):
        for key in ("", "chunk-0007", "chunk-0007:x", "bad key:1", "chunk-0007:1:2"):
            with self.assertRaises(worker.RequestError, msg=key):
                request(valid_payload(), key=key)


# --------------------------------------------------------------------------- #
# Submission and idempotency                                                    #
# --------------------------------------------------------------------------- #


class SubmitTests(unittest.TestCase):
    def test_same_key_never_creates_a_second_run(self):
        d = deps()
        submitter = worker.ScanSubmitter(d)
        parsed = request()

        first = submitter.submit(parsed)
        second = submitter.submit(parsed)

        self.assertTrue(first.created)
        self.assertFalse(second.created)
        self.assertEqual(first.handle["runId"], second.handle["runId"])
        self.assertEqual(first.handle["runId"], worker.run_id_for(parsed.idempotency_key))
        self.assertEqual(len(d.spawn.jobs), 1)

    def test_binds_by_chunk_before_returning(self):
        d = deps()
        submitted = worker.ScanSubmitter(d).submit(request())
        run_id = d.runs.get_by_chunk("chunk-0007")
        self.assertEqual(run_id, submitted.handle["runId"])
        self.assertEqual(d.runs.get_by_idem("chunk-0007:1"), run_id)

    def test_a_new_attempt_gets_a_new_run(self):
        d = deps()
        submitter = worker.ScanSubmitter(d)
        first = submitter.submit(request(key="chunk-0007:1"))
        second = submitter.submit(request(key="chunk-0007:2"))
        self.assertNotEqual(first.handle["runId"], second.handle["runId"])
        self.assertEqual(d.runs.get_by_chunk("chunk-0007"), second.handle["runId"])

    def test_modal_dict_store_round_trip(self):
        store = worker.ModalDictRunStore(FakeDict())
        record = worker.RunRecord(
            run_id="run_1",
            chunk_id="chunk-1",
            source_id="source-1",
            idempotency_key="chunk-1:1",
            created_at=1.0,
            updated_at=1.0,
        )
        self.assertTrue(store.create(record))
        self.assertFalse(store.create(record))
        store.bind_idem("chunk-1:1", "run_1")
        store.bind_chunk("chunk-1", "run_1")
        self.assertEqual(store.get_by_idem("chunk-1:1"), "run_1")
        self.assertEqual(store.get_by_chunk("chunk-1"), "run_1")
        self.assertEqual(store.get("run_1").chunk_id, "chunk-1")
        self.assertFalse(store.is_cancelled("run_1"))
        store.request_cancel("run_1")
        self.assertTrue(store.is_cancelled("run_1"))

    def test_a_replay_after_a_terminal_run_does_not_spawn_again(self):
        d = deps()
        submitter = worker.ScanSubmitter(d)
        first = submitter.submit(request())
        worker.execute_run(first.handle["runId"], request(), d)
        self.assertEqual(d.runs.get(first.handle["runId"]).state, "done")

        replay = submitter.submit(request())

        self.assertFalse(replay.created)
        self.assertEqual(replay.handle["runId"], first.handle["runId"])
        self.assertEqual(len(d.spawn.jobs), 1)

    def test_a_blind_retry_after_failure_does_not_relaunch(self):
        # A failed run is terminal. Re-posting the same key must return the same
        # run, not start a second executor; a genuine retry needs a new attempt.
        d = deps(gpu="A100")
        submitter = worker.ScanSubmitter(d)
        first = submitter.submit(request())
        worker.execute_run(first.handle["runId"], request(), d)
        self.assertEqual(d.runs.get(first.handle["runId"]).state, "failed")

        replay = submitter.submit(request())

        self.assertFalse(replay.created)
        self.assertEqual(replay.handle["runId"], first.handle["runId"])
        self.assertEqual(len(d.spawn.jobs), 1)
        self.assertNotEqual(
            submitter.submit(request(key="chunk-0007:2")).handle["runId"],
            first.handle["runId"],
        )

    def test_a_spawn_crash_leaves_an_adoptable_binding(self):
        d = deps(spawn=ExplodingSpawner())

        with self.assertRaises(RuntimeError):
            worker.ScanSubmitter(d).submit(request())

        # The record and both bindings were written before the crash, so a lost
        # reply can still be recovered by chunk id.
        run_id = d.runs.get_by_chunk("chunk-0007")
        self.assertIsNotNone(run_id)
        self.assertEqual(d.runs.get_by_idem("chunk-0007:1"), run_id)
        self.assertEqual(d.runs.get(run_id).state, "queued")

    def test_a_restart_with_a_durable_store_adopts_the_same_run(self):
        backing = FakeDict()
        first = worker.ScanSubmitter(
            deps(runs=worker.ModalDictRunStore(backing))
        ).submit(request())

        # A "restarted" process rebuilds the store over the same dict and has a
        # fresh spawner. The deterministic id must prevent a second executor.
        second_deps = deps(
            runs=worker.ModalDictRunStore(backing),
            spawn=RecordingSpawner(),
        )
        replay = worker.ScanSubmitter(second_deps).submit(request())

        self.assertFalse(replay.created)
        self.assertEqual(replay.handle["runId"], first.handle["runId"])
        self.assertEqual(len(second_deps.spawn.jobs), 0)


# --------------------------------------------------------------------------- #
# Execution                                                                     #
# --------------------------------------------------------------------------- #


class ExecutionTests(unittest.TestCase):
    def _record(self, d):
        submitted = worker.ScanSubmitter(d).submit(request())
        return submitted.handle["runId"]

    def test_placeholder_pipeline_fails_without_usage(self):
        d = deps(media=worker.UnavailableMediaReader())
        run_id = self._record(d)
        worker.execute_run(run_id, request(), d)

        record = d.runs.get(run_id)
        self.assertEqual(record.state, "failed")
        self.assertIn("not implemented", record.error)
        self.assertIsNone(record.result)

    def test_success_reports_measured_usage_and_artifacts(self):
        d = deps(
            observations=FakeObservations(),
            gpu="L40S",
        )
        run_id = self._record(d)
        worker.execute_run(run_id, request(), d)

        record = d.runs.get(run_id)
        self.assertEqual(record.state, "done", record.error)
        result = record.result

        self.assertEqual(result["chunkId"], "chunk-0007")
        self.assertEqual(result["gpu"], "L40S")
        self.assertGreater(result["gpuSeconds"], 0)
        self.assertGreater(result["computeSeconds"], 0)
        self.assertGreater(result["realtimeFactor"], 0)
        self.assertEqual(result["artifacts"]["wordCount"], 2)
        self.assertTrue(result["artifacts"]["verified"])
        self.assertEqual(
            result["artifacts"]["transcriptHash"],
            worker.transcript_hash(
                {
                    "chunkId": "chunk-0007",
                    "sourceId": "source-abc123",
                    "startSec": 600,
                    "endSec": 1230,
                    "model": "large-v2",
                    "words": [
                        {"word": "Hello", "start": 0.1, "end": 0.4},
                        {"word": "world", "start": 0.4, "end": 0.9},
                    ],
                }
            ),
        )
        self.assertEqual(result["artifacts"]["observationsKey"], "observations/source-abc123/chunk-0007.json")
        self.assertEqual(result["artifacts"]["sceneCount"], 2)
        self.assertEqual(result["artifacts"]["rmsPeak"], 0.692)
        self.assertGreater(result["artifacts"]["audioBytes"], 0)
        self.assertIn("transcripts/source-abc123/chunk-0007.json", d.uploader.json)
        self.assertEqual(
            d.uploader.json["observations/source-abc123/chunk-0007.json"]["chunkId"],
            "chunk-0007",
        )

    def test_unverified_transcript_is_carried_through(self):
        class Unverified(FakeTranscriber):
            def transcribe(self, audio_path, **kwargs):
                result = super().transcribe(audio_path, **kwargs)
                result["verified"] = False
                return result

        d = deps(transcriber=Unverified())
        run_id = self._record(d)
        worker.execute_run(run_id, request(), d)
        record = d.runs.get(run_id)
        self.assertEqual(record.state, "done")
        self.assertFalse(record.result["artifacts"]["verified"])

    def test_cancel_before_start_does_no_work(self):
        d = deps()
        run_id = self._record(d)
        d.runs.request_cancel(run_id)
        worker.execute_run(run_id, request(), d)

        self.assertEqual(d.runs.get(run_id).state, "cancelled")
        self.assertEqual(d.media.calls, 0)

    def test_cancel_during_transcription_stops_upload(self):
        d = deps()
        run_id = self._record(d)

        def cancel():
            d.runs.request_cancel(run_id)

        d.transcriber = FakeTranscriber(cancel=cancel)
        worker.execute_run(run_id, request(), d)

        self.assertEqual(d.runs.get(run_id).state, "cancelled")
        self.assertEqual(d.uploader.files, {})

    def test_zero_measurement_is_refused(self):
        # A clock that never advances produces gpuSeconds == 0; the run must fail
        # instead of reporting a free dispatch.
        d = deps(monotonic=lambda: 5.0)
        run_id = self._record(d)
        worker.execute_run(run_id, request(), d)
        record = d.runs.get(run_id)
        self.assertEqual(record.state, "failed")
        self.assertIn("zero-cost", record.error)

    def test_a_successful_result_satisfies_the_wire_contract(self):
        d = deps(observations=FakeObservations())
        run_id = self._record(d)
        worker.execute_run(run_id, request(), d)

        result = d.runs.get(run_id).result
        self.assertEqual(worker.scan_result_problems(result), [])
        self.assertIn(result["gpu"], worker.GPU_TYPES)

    def test_an_invalid_gpu_label_fails_before_uploading(self):
        d = deps(gpu="A100")
        run_id = self._record(d)
        worker.execute_run(run_id, request(), d)

        record = d.runs.get(run_id)
        self.assertEqual(record.state, "failed")
        self.assertIn("wire contract", record.error)
        self.assertIsNone(record.result)
        # Nothing was persisted for a result that could never be accepted.
        self.assertEqual(d.uploader.files, {})
        self.assertEqual(d.uploader.json, {})

    def test_the_uploaded_transcript_hash_matches_the_result(self):
        d = deps()
        run_id = self._record(d)
        worker.execute_run(run_id, request(), d)

        result = d.runs.get(run_id).result
        uploaded = d.uploader.json[
            f"transcripts/source-abc123/chunk-0007.json"
        ]
        self.assertEqual(uploaded["hash"], result["artifacts"]["transcriptHash"])
        self.assertEqual(
            uploaded["hash"],
            worker.transcript_hash(
                {
                    "chunkId": "chunk-0007",
                    "sourceId": "source-abc123",
                    "startSec": 600,
                    "endSec": 1230,
                    "model": "large-v2",
                    "words": [
                        {"word": "Hello", "start": 0.1, "end": 0.4},
                        {"word": "world", "start": 0.4, "end": 0.9},
                    ],
                }
            ),
        )

    def test_cancelling_after_completion_does_not_rewrite_the_run(self):
        d = deps()
        run_id = self._record(d)
        worker.execute_run(run_id, request(), d)
        self.assertEqual(d.runs.get(run_id).state, "done")

        d.runs.request_cancel(run_id)
        worker.execute_run(run_id, request(), d)

        self.assertEqual(d.runs.get(run_id).state, "done")


# --------------------------------------------------------------------------- #
# Dispatch transport                                                            #
# --------------------------------------------------------------------------- #


class TransportTests(unittest.TestCase):
    def test_payload_round_trips_the_dispatch_identity(self):
        parsed = request()
        payload = parsed.to_payload()
        self.assertEqual(payload["idempotencyKey"], "chunk-0007:1")
        self.assertEqual(worker.ScanRequest.from_payload(payload), parsed)

    def test_a_payload_without_a_key_is_refused(self):
        payload = request().to_payload()
        payload.pop("idempotencyKey")
        with self.assertRaises(worker.RequestError):
            worker.ScanRequest.from_payload(payload)


class DispatchTests(unittest.TestCase):
    def test_dispatch_replaces_the_local_spawner(self):
        calls = []

        def dispatch(run_id, parsed):
            calls.append((run_id, parsed))

        d = deps(dispatch=dispatch, spawn=RecordingSpawner())
        submitted = worker.ScanSubmitter(d).submit(request())

        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], submitted.handle["runId"])
        self.assertEqual(calls[0][1], request())
        self.assertEqual(d.spawn.jobs, [])


class RestartTests(unittest.TestCase):
    def test_a_restart_adopts_a_running_run_and_never_respawns_it(self):
        backing = FakeDict()
        first = worker.ScanSubmitter(
            deps(runs=worker.ModalDictRunStore(backing))
        ).submit(request())
        run_id = first.handle["runId"]

        store = worker.ModalDictRunStore(backing)
        record = store.get(run_id)
        store.put(worker.replace(record, state="running", stage="transcribing"))

        second_deps = deps(
            runs=worker.ModalDictRunStore(backing),
            spawn=RecordingSpawner(),
        )
        replay = worker.ScanSubmitter(second_deps).submit(request())

        self.assertFalse(replay.created)
        self.assertEqual(replay.handle["runId"], run_id)
        self.assertEqual(replay.handle["state"], "running")
        self.assertEqual(second_deps.spawn.jobs, [])


# --------------------------------------------------------------------------- #
# Observation contract and failure cleanup                                      #
# --------------------------------------------------------------------------- #


class ObservationTests(unittest.TestCase):
    def _observations(self, **overrides):
        payload = {
            "chunkId": "chunk-0007",
            "sceneCuts": [601.0, 605.0],
            "loudness": [{"atSec": 601.0, "rmsDbfs": -18.5}],
        }
        payload.update(overrides)
        return payload

    def test_a_valid_object_is_deduplicated_and_rounded(self):
        cleaned = worker.validate_observations(
            self._observations(sceneCuts=[601.0, 601.0004, 605.0]),
            chunk_id="chunk-0007",
            start_sec=600,
            end_sec=1230,
        )
        self.assertEqual(cleaned["sceneCuts"], [601.0, 605.0])
        self.assertEqual(cleaned["chunkId"], "chunk-0007")

    def test_a_chunk_mismatch_is_refused(self):
        with self.assertRaises(worker.DependencyUnavailable):
            worker.validate_observations(
                self._observations(chunkId="other"),
                chunk_id="chunk-0007",
                start_sec=600,
                end_sec=1230,
            )

    def test_a_timestamp_outside_the_chunk_plus_tolerance_is_refused(self):
        with self.assertRaises(worker.DependencyUnavailable):
            worker.validate_observations(
                self._observations(sceneCuts=[597.0]),
                chunk_id="chunk-0007",
                start_sec=600,
                end_sec=1230,
            )
        # Exactly two seconds outside is the documented tolerance.
        worker.validate_observations(
            self._observations(sceneCuts=[598.0]),
            chunk_id="chunk-0007",
            start_sec=600,
            end_sec=1230,
        )

    def test_positive_dbfs_is_a_contract_violation(self):
        with self.assertRaises(worker.DependencyUnavailable):
            worker.validate_observations(
                self._observations(
                    loudness=[{"atSec": 601.0, "rmsDbfs": 3.0}]
                ),
                chunk_id="chunk-0007",
                start_sec=600,
                end_sec=1230,
            )

    def test_chat_counts_must_be_integers(self):
        with self.assertRaises(worker.DependencyUnavailable):
            worker.validate_observations(
                self._observations(chat=[{"atSec": 601.0, "count": 1.5}]),
                chunk_id="chunk-0007",
                start_sec=600,
                end_sec=1230,
            )

    def test_invalid_observations_fail_before_any_upload(self):
        class BadObservations(FakeObservations):
            def extract(self, *args, **kwargs):
                return {
                    "chunkId": kwargs["chunk_id"],
                    "sceneCuts": [-1.0],
                    "loudness": [],
                }

        d = deps(observations=BadObservations())
        run_id = worker.ScanSubmitter(d).submit(request()).handle["runId"]
        worker.execute_run(run_id, request(), d)

        record = d.runs.get(run_id)
        self.assertEqual(record.state, "failed")
        self.assertIn("ChunkObservationsSchema", record.error)
        self.assertEqual(d.uploader.files, {})
        self.assertEqual(d.uploader.json, {})


class CleanupTests(unittest.TestCase):
    def _run(self, d):
        run_id = worker.ScanSubmitter(d).submit(request()).handle["runId"]
        worker.execute_run(run_id, request(), d)
        return run_id

    def test_a_failed_second_upload_removes_the_first_and_the_partial(self):
        d = deps(observations=FakeObservations())
        d.uploader.fail_on = "transcripts/source-abc123/chunk-0007.json"
        run_id = self._run(d)

        record = d.runs.get(run_id)
        self.assertEqual(record.state, "failed")
        self.assertIn(
            "sources/source-abc123/chunks/chunk-0007/audio.wav",
            d.uploader.deleted,
        )
        self.assertIn(
            "transcripts/source-abc123/chunk-0007.json",
            d.uploader.deleted,
        )
        self.assertEqual(d.uploader.files, {})
        self.assertEqual(d.uploader.json, {})

    def test_cancel_during_upload_cleans_up_every_attempted_object(self):
        d = deps(observations=FakeObservations())
        run_id = worker.ScanSubmitter(d).submit(request()).handle["runId"]

        def cancel_after_audio(key):
            if key.endswith("audio.wav"):
                d.runs.request_cancel(run_id)

        d.uploader.before_upload = cancel_after_audio
        worker.execute_run(run_id, request(), d)

        self.assertEqual(d.runs.get(run_id).state, "cancelled")
        self.assertIn(
            "sources/source-abc123/chunks/chunk-0007/audio.wav",
            d.uploader.deleted,
        )
        self.assertIn(
            "transcripts/source-abc123/chunk-0007.json",
            d.uploader.deleted,
        )
        self.assertEqual(d.uploader.files, {})
        self.assertEqual(d.uploader.json, {})

    def test_a_media_bundle_passes_the_video_to_observations(self):
        class BundleMedia:
            available = True

            def read_range(self, media, dest_dir):
                audio = Path(dest_dir) / "audio.wav"
                audio.write_bytes(b"RIFF")
                video = Path(dest_dir) / "video.mp4"
                video.write_bytes(b"VIDEO")
                return worker.MediaBundle(audio_path=audio, video_path=video)

        observations = FakeObservations()
        d = deps(media=BundleMedia(), observations=observations)
        self._run(d)

        call = observations.calls[0]
        self.assertEqual(call["chunk_id"], "chunk-0007")
        self.assertEqual(call["end_sec"], 1230)
        self.assertIsNotNone(call["video_path"])
        self.assertTrue(str(call["video_path"]).endswith("video.mp4"))


# --------------------------------------------------------------------------- #
# Health                                                                        #
# --------------------------------------------------------------------------- #


class HealthTests(unittest.TestCase):
    def test_placeholder_worker_is_not_ready_for_asr(self):
        health = worker.build_health(deps(transcriber=worker.UnavailableTranscriber()))
        self.assertFalse(health["asrRemote"])
        self.assertFalse(health["asrLocal"])
        self.assertFalse(health["fonts"])
        self.assertIn("buildId", health)
        self.assertEqual(health["buildId"], "build-test")

    def test_real_transcriber_reports_remote_asr(self):
        health = worker.build_health(deps())
        self.assertTrue(health["asrRemote"])
        self.assertEqual(health["modelId"], "large-v2")

    def test_missing_build_id_is_omitted_not_invented(self):
        health = worker.build_health(deps(build_id=None))
        self.assertNotIn("buildId", health)

    def test_missing_observations_keeps_the_worker_not_ready(self):
        health = worker.build_health(deps(observations=None))
        self.assertFalse(health["ready"])
        self.assertFalse(health["pipeline"]["observations"])
        self.assertEqual(health["pipelineSource"], "measured")

    def test_all_measured_stages_make_the_worker_ready(self):
        health = worker.build_health(deps(observations=FakeObservations()))
        self.assertTrue(health["ready"])
        self.assertEqual(
            health["pipeline"],
            {"media": True, "asr": True, "observations": True, "upload": True},
        )

    def test_a_declared_pipeline_can_attest_the_web_container(self):
        declared = {stage: True for stage in worker.PIPELINE_STAGES}
        health = worker.build_health(
            deps(
                transcriber=worker.UnavailableTranscriber(),
                observations=None,
                pipeline=declared,
            )
        )
        self.assertTrue(health["ready"])
        self.assertTrue(health["asrRemote"])
        self.assertEqual(health["pipelineSource"], "declared")

    def test_a_declared_false_stage_blocks_readiness(self):
        declared = {stage: True for stage in worker.PIPELINE_STAGES}
        declared["observations"] = False
        health = worker.build_health(
            deps(observations=None, pipeline=declared)
        )
        self.assertFalse(health["ready"])

    def test_required_stages_can_be_narrowed_for_a_transcript_only_worker(self):
        health = worker.build_health(
            deps(observations=None, required_stages=("media", "asr", "upload"))
        )
        self.assertTrue(health["ready"])


# --------------------------------------------------------------------------- #
# HTTP (optional)                                                               #
# --------------------------------------------------------------------------- #

try:  # pragma: no cover - environment dependent
    import warnings

    warnings.filterwarnings(
        "ignore",
        message=r"Using `httpx` with `starlette\.testclient` is deprecated",
    )
    import fastapi  # noqa: F401
    from fastapi.testclient import TestClient  # noqa: F401

    FASTAPI_AVAILABLE = True
except Exception:  # pragma: no cover
    FASTAPI_AVAILABLE = False


@unittest.skipUnless(FASTAPI_AVAILABLE, "fastapi/httpx not installed")
class HttpTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.dict(os.environ, {"WORKER_AUTH_TOKEN": "unit-test-token"})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.auth = {"Authorization": "Bearer unit-test-token"}
        self.d = deps()
        self.app = worker.create_app(self.d)
        self.client = TestClient(self.app, headers=self.auth)
        self.headers = {"Idempotency-Key": "chunk-0007:1"}

    def _submit(self, payload=None, headers=None, client=None):
        return (client or self.client).post(
            "/v1/scan",
            json=payload if payload is not None else valid_payload(),
            headers=headers or self.headers,
        )

    def test_health_reports_the_measured_surface(self):
        response = self.client.get("/v1/health")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        for key in ("ffmpeg", "ffprobe", "ytdlp", "fonts", "diskFreeMb"):
            self.assertIn(key, body)
        self.assertTrue(body["asrRemote"])
        self.assertEqual(body["modelId"], "large-v2")
        self.assertEqual(body["buildId"], "build-test")
        self.assertIsInstance(body["diskFreeMb"], int)

    def test_scan_requires_an_idempotency_key(self):
        response = self.client.post("/v1/scan", json=valid_payload())
        self.assertEqual(response.status_code, 400)

    def test_scan_without_a_media_locator_is_400(self):
        payload = valid_payload()
        payload.pop("source")
        response = self._submit(payload)

        self.assertEqual(response.status_code, 400)
        self.assertIn("source", response.json()["detail"])

    def test_scan_with_invalid_timestamps_is_400(self):
        response = self._submit(valid_payload(startSec=600, endSec=600))

        self.assertEqual(response.status_code, 400)
        self.assertIn("endSec", response.json()["detail"])

    def test_scan_with_a_non_object_body_is_422(self):
        response = self._submit(payload=[])

        # FastAPI rejects the body before the route sees it; still a clear 4xx,
        # never a 5xx or a dispatch.
        self.assertEqual(response.status_code, 422)

    def test_scan_is_idempotent(self):
        first = self._submit()
        second = self._submit()

        self.assertEqual(first.status_code, 202)
        self.assertEqual(second.status_code, 200)
        self.assertEqual(first.json()["runId"], second.json()["runId"])

    def test_a_replay_never_spawns_a_second_executor(self):
        d = deps(spawn=ImmediateSpawner())
        client = TestClient(worker.create_app(d), headers=self.auth)

        first = self._submit(client=client)
        second = self._submit(client=client)
        third = self._submit(client=client)

        self.assertEqual([first.status_code, second.status_code, third.status_code], [202, 200, 200])
        # The first submit ran the (fake) pipeline once; replays did not.
        self.assertEqual(d.media.calls, 1)

    def test_a_new_attempt_is_a_new_run(self):
        first = self._submit(headers={"Idempotency-Key": "chunk-0007:1"})
        second = self._submit(headers={"Idempotency-Key": "chunk-0007:2"})

        self.assertEqual([first.status_code, second.status_code], [202, 202])
        self.assertNotEqual(first.json()["runId"], second.json()["runId"])

    def test_run_by_id_and_unknown(self):
        run_id = self._submit().json()["runId"]

        found = self.client.get(f"/v1/runs/{run_id}")
        self.assertEqual(found.status_code, 200)
        self.assertEqual(found.json()["runId"], run_id)
        self.assertEqual(found.json()["chunkId"], "chunk-0007")

        missing = self.client.get("/v1/runs/unknown")
        self.assertEqual(missing.status_code, 404)
        self.assertIn("detail", missing.json())

    def test_by_chunk_and_not_found(self):
        self._submit()

        found = self.client.get("/v1/runs/by-chunk/chunk-0007")
        self.assertEqual(found.status_code, 200)
        self.assertEqual(found.json()["chunkId"], "chunk-0007")

        missing = self.client.get("/v1/runs/by-chunk/unknown")
        self.assertEqual(missing.status_code, 404)
        # The Node client reads `detail`; the message must be present.
        self.assertEqual(missing.json()["detail"], "no run for this chunk")

    def test_cancel_is_idempotent_and_unknown_is_success(self):
        run_id = self._submit().json()["runId"]

        self.assertEqual(
            self.client.post(f"/v1/runs/{run_id}/cancel").status_code, 204
        )
        self.assertEqual(
            self.client.post(f"/v1/runs/{run_id}/cancel").status_code, 204
        )
        self.assertEqual(self.client.post("/v1/runs/unknown/cancel").status_code, 204)

    def test_cancelling_a_queued_run_marks_it_cancelled(self):
        run_id = self._submit().json()["runId"]

        self.assertEqual(
            self.client.post(f"/v1/runs/{run_id}/cancel").status_code, 204
        )
        self.assertEqual(
            self.client.get(f"/v1/runs/{run_id}").json()["state"], "cancelled"
        )

    def test_cancelling_a_done_run_is_a_noop(self):
        d = deps(spawn=ImmediateSpawner())
        client = TestClient(worker.create_app(d), headers=self.auth)
        run_id = self._submit(client=client).json()["runId"]
        self.assertEqual(client.get(f"/v1/runs/{run_id}").json()["state"], "done")

        self.assertEqual(client.post(f"/v1/runs/{run_id}/cancel").status_code, 204)
        self.assertEqual(client.get(f"/v1/runs/{run_id}").json()["state"], "done")

    def test_a_spawn_crash_is_adoptable_by_chunk(self):
        d = deps(spawn=ExplodingSpawner())
        client = TestClient(
            worker.create_app(d),
            headers=self.auth,
            raise_server_exceptions=False,
        )

        crashed = self._submit(client=client)
        self.assertEqual(crashed.status_code, 500)

        # The bindings were written before the crash, so the caller can recover
        # the accepted run instead of retrying blindly.
        found = client.get("/v1/runs/by-chunk/chunk-0007")
        self.assertEqual(found.status_code, 200)
        self.assertEqual(found.json()["state"], "queued")

    def test_scan_rejects_a_mismatched_idempotency_key(self):
        response = self._submit(headers={"Idempotency-Key": "other-chunk:1"})

        self.assertEqual(response.status_code, 400)
        self.assertIn("names chunk", response.json()["detail"])


@unittest.skipUnless(FASTAPI_AVAILABLE, "fastapi/httpx not installed")
class AuthHttpTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.dict(os.environ, {"WORKER_AUTH_TOKEN": "s3cret"})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.d = deps()
        self.client = TestClient(worker.create_app(self.d))
        self.good = {"Authorization": "Bearer s3cret"}
        self.headers = {"Idempotency-Key": "chunk-0007:1", **self.good}

    def test_health_requires_the_token(self):
        self.assertEqual(self.client.get("/v1/health").status_code, 401)
        self.assertEqual(
            self.client.get(
                "/v1/health", headers={"Authorization": "Bearer wrong"}
            ).status_code,
            401,
        )
        self.assertEqual(
            self.client.get("/v1/health", headers=self.good).status_code, 200
        )

    def test_scan_requires_the_token_before_validation(self):
        unauthorized = self.client.post(
            "/v1/scan",
            json=valid_payload(),
            headers={"Idempotency-Key": "chunk-0007:1"},
        )
        self.assertEqual(unauthorized.status_code, 401)

        authorized = self.client.post(
            "/v1/scan", json=valid_payload(), headers=self.headers
        )
        self.assertNotEqual(authorized.status_code, 401)

    def test_the_legacy_auth_token_is_accepted_when_the_worker_name_is_absent(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("WORKER_AUTH_TOKEN", None)
            os.environ["AUTH_TOKEN"] = "legacy-token"
            client = TestClient(worker.create_app(deps()))

            self.assertEqual(
                client.get(
                    "/v1/health",
                    headers={"Authorization": "Bearer legacy-token"},
                ).status_code,
                200,
            )

    def test_a_worker_without_a_token_fails_closed(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("WORKER_AUTH_TOKEN", None)
            os.environ.pop("AUTH_TOKEN", None)
            client = TestClient(worker.create_app(deps()))

            self.assertEqual(client.get("/v1/health").status_code, 503)
            # The old ``Bearer None`` mistake must not become a bypass.
            self.assertEqual(
                client.get(
                    "/v1/health",
                    headers={"Authorization": "Bearer None"},
                ).status_code,
                503,
            )


if __name__ == "__main__":
    unittest.main()
