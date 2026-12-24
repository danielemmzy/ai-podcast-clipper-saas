"""Import-only checks for the separate Modal app.

The app module constructs a ``modal.App``, image and named resources at import
time. That must stay a local, side-effect-free operation: importing this file
must not deploy, invoke a function, start a GPU or read a secret. These tests
assert that shape, then stop. They never call ``.spawn`` or ``.remote``.
"""

from __future__ import annotations

import unittest

import chunk_worker as worker


class ModalAppTests(unittest.TestCase):
    def setUp(self) -> None:
        try:
            import modal  # noqa: F401
        except ImportError:  # pragma: no cover - modal is a deployment dependency
            self.skipTest("modal is not installed in this environment")
        import modal_chunk_worker

        self.app = modal_chunk_worker

    def test_the_app_is_separate_from_the_legacy_entry_point(self):
        self.assertEqual(self.app.APP_NAME, "ai-podcast-clipper-chunk-worker")
        self.assertNotEqual(self.app.APP_NAME, "ai-podcast-clipper")

    def test_the_reported_gpu_is_one_the_ledger_can_price(self):
        self.assertIn(self.app.GPU, worker.GPU_TYPES)
        self.assertIn(self.app.GPU, ("L40S", "T4"))

    def test_the_web_surface_and_gpu_method_are_declared(self):
        self.assertIsNotNone(self.app.web)
        self.assertTrue(hasattr(self.app.ChunkWorker, "process"))

    def test_dispatch_is_a_local_function_not_a_live_call(self):
        # Defining the dispatcher must not invoke anything; only a request can.
        self.assertTrue(callable(self.app._dispatch))

    def test_build_id_is_deterministic_and_changes_with_source(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "chunk_worker.py").write_text("one", encoding="utf-8")
            first = self.app.compute_build_id(root)
            second = self.app.compute_build_id(root)
            self.assertEqual(first, second)
            self.assertEqual(len(first), 40)
            (root / "chunk_worker.py").write_text("two", encoding="utf-8")
            self.assertNotEqual(first, self.app.compute_build_id(root))

    def test_the_attestation_reaches_only_the_web_container(self):
        original_ready = self.app.PIPELINE_READY
        original_build = self.app.BUILD_ID
        self.app.PIPELINE_READY = True
        self.app.BUILD_ID = "build-test"
        try:
            web_env = self.app._container_env(attest_web=True)
            gpu_env = self.app._container_env()
        finally:
            self.app.PIPELINE_READY = original_ready
            self.app.BUILD_ID = original_build

        self.assertEqual(web_env["WORKER_BUILD_ID"], "build-test")
        self.assertEqual(web_env["WORKER_PIPELINE_READY"], "1")
        self.assertEqual(gpu_env["WORKER_BUILD_ID"], "build-test")
        self.assertNotIn("WORKER_PIPELINE_READY", gpu_env)


if __name__ == "__main__":
    unittest.main()
