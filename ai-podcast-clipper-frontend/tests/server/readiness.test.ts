import test from "node:test";
import assert from "node:assert/strict";

import type {
  Health,
  ProbeRequest,
  RenderRequest,
  RunHandle,
  ScanChunkRequest,
  SourceMeta,
} from "../../src/lib/contracts.ts";
import { GatewayUnavailableError } from "../../src/server/gateway.ts";
import type { WorkerGateway } from "../../src/server/gateway.ts";
import {
  WorkerNotReadyError,
  assessReadiness,
  preflightWorker,
  withReadiness,
} from "../../src/server/readiness.ts";

const RUN: RunHandle = { runId: "run-1", state: "running", progress: 0 };

function healthy(overrides: Partial<Health> = {}): Health {
  return {
    ffmpeg: true,
    ffprobe: true,
    ytdlp: true,
    fonts: true,
    diskFreeMb: 5_000,
    asrLocal: false,
    asrRemote: true,
    buildId: "build-7",
    modelId: "whisper-small-int8",
    volumeWarm: true,
    ready: true,
    pipeline: {
      media: true,
      asr: true,
      observations: true,
      upload: true,
    },
    pipelineSource: "measured",
    ...overrides,
  };
}

interface Stub extends WorkerGateway {
  calls: string[];
  health_: Health;
}

function stub(health: Health): Stub {
  const calls: string[] = [];
  const gateway: Stub = {
    calls,
    health_: health,
    async probe(_request: ProbeRequest): Promise<SourceMeta> {
      calls.push("probe");
      throw new Error("probe is not part of this test");
    },
    async scanChunk(
      _request: ScanChunkRequest,
      _key: string,
    ): Promise<RunHandle> {
      calls.push("scanChunk");
      return RUN;
    },
    async getRun(_runId: string): Promise<RunHandle> {
      calls.push("getRun");
      return RUN;
    },
    async getRunByChunk(_chunkId: string): Promise<RunHandle | null> {
      calls.push("getRunByChunk");
      return null;
    },
    async cancelRun(_runId: string): Promise<void> {
      calls.push("cancelRun");
    },
    async render(
      _request: RenderRequest,
      _key: string,
    ): Promise<RunHandle> {
      calls.push("render");
      return RUN;
    },
    async health(): Promise<Health> {
      calls.push("health");
      return gateway.health_;
    },
  };
  return gateway;
}

const SCAN: ScanChunkRequest = {
  sourceId: "source-1",
  chunkId: "chunk-1",
  sectionId: "section-1",
  source: { kind: "UPLOAD", key: "sources/source-1/original" },
  startSec: 0,
  endSec: 600,
  asr: "modal",
};

/* --------------------------------------------------------------- assess */

test("a healthy worker passes every default check", () => {
  const verdict = assessReadiness(healthy());
  assert.deepEqual(verdict, { ok: true, reasons: [] });
});

test("missing binaries and remote ASR are named individually", () => {
  const verdict = assessReadiness(
    healthy({ ffmpeg: false, ffprobe: false, asrRemote: false }),
  );

  assert.equal(verdict.ok, false);
  assert.equal(verdict.reasons.length, 3);
  assert.match(verdict.reasons.join("; "), /ffmpeg/);
  assert.match(verdict.reasons.join("; "), /ffprobe/);
  assert.match(verdict.reasons.join("; "), /remote ASR/);
});

test("missing worker configuration blocks readiness and names the variables", () => {
  const verdict = assessReadiness(
    healthy({ configProblems: ["S3_BUCKET_NAME", "AUTH_TOKEN"] }),
  );
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reasons.length, 2);
  assert.match(verdict.reasons.join("; "), /S3_BUCKET_NAME/);
  assert.match(verdict.reasons.join("; "), /AUTH_TOKEN/);
});

test("identity is required by default so a stale image cannot serve", () => {
  const verdict = assessReadiness(
    healthy({ buildId: undefined, modelId: undefined }),
  );

  assert.equal(verdict.ok, false);
  assert.equal(verdict.reasons.length, 2);

  assert.deepEqual(
    assessReadiness(healthy({ buildId: undefined, modelId: undefined }), {
      requireIdentity: false,
    }),
    { ok: true, reasons: [] },
  );
});

test("a remote disk below the analysis budget is a refusal", () => {
  const verdict = assessReadiness(healthy({ diskFreeMb: 200 }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join("; "), /needed for analysis/);

  assert.deepEqual(assessReadiness(healthy({ diskFreeMb: 0 }), { requireDisk: false }), {
    ok: true,
    reasons: [],
  });
});

test("a cold volume is only a problem when explicitly required", () => {
  assert.deepEqual(assessReadiness(healthy({ volumeWarm: false })), {
    ok: true,
    reasons: [],
  });

  const verdict = assessReadiness(healthy({ volumeWarm: false }), {
    requireVolumeWarm: true,
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join("; "), /cold/);

  const unknown = assessReadiness(healthy({ volumeWarm: undefined }), {
    requireVolumeWarm: true,
  });
  assert.equal(unknown.ok, false);
});

test("a worker that reports itself unready is refused", () => {
  const verdict = assessReadiness(
    healthy({
      ready: false,
      asrRemote: false,
      pipeline: {
        media: true,
        asr: false,
        observations: false,
        upload: false,
      },
    }),
  );

  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join("; "), /not report the chunk pipeline/);
  assert.match(
    verdict.reasons.join("; "),
    /pipeline stages are not ready: asr, observations, upload/,
  );
});

test("a missing ready flag is treated as not ready", () => {
  const verdict = assessReadiness(healthy({ ready: undefined }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join("; "), /not report the chunk pipeline/);
});

test("a missing pipeline map is a refusal, not an assumption", () => {
  const verdict = assessReadiness(healthy({ pipeline: undefined }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join("; "), /pipeline readiness is missing/);
});

test("a contradictory ready flag cannot hide an unready stage", () => {
  const verdict = assessReadiness(
    healthy({
      ready: true,
      pipeline: {
        media: true,
        asr: true,
        observations: false,
        upload: true,
      },
    }),
  );
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join("; "), /observations/);
});

test("the pipeline gate can be waived only explicitly", () => {
  const legacy = healthy({ ready: undefined, pipeline: undefined });
  assert.equal(assessReadiness(legacy).ok, false);
  assert.deepEqual(assessReadiness(legacy, { requirePipeline: false }), {
    ok: true,
    reasons: [],
  });
});

/* ------------------------------------------------------------ withReadiness */

test("a dispatch against an unready worker never reaches it", async () => {
  const inner = stub(healthy({ ffprobe: false }));
  const gated = withReadiness(inner);

  await assert.rejects(
    () => gated.scanChunk(SCAN, "chunk-1:1"),
    (error: unknown) =>
      error instanceof WorkerNotReadyError &&
      error instanceof GatewayUnavailableError &&
      /ffprobe/.test(error.message),
  );

  assert.deepEqual(inner.calls, ["health"], "the worker saw no dispatch");
});

test("a ready worker receives exactly one dispatch", async () => {
  const inner = stub(healthy());
  const gated = withReadiness(inner);

  const handle = await gated.scanChunk(SCAN, "chunk-1:1");

  assert.deepEqual(handle, RUN);
  assert.deepEqual(inner.calls, ["health", "scanChunk"]);
});

test("polling and cancelling pass through even when the worker went unready", async () => {
  const inner = stub(healthy({ ffmpeg: false, asrRemote: false }));
  const gated = withReadiness(inner);

  assert.deepEqual(await gated.getRun("run-1"), RUN);
  await gated.cancelRun("run-1");

  assert.deepEqual(inner.calls, ["getRun", "cancelRun"], "no health call for cleanup");
});

test("readiness options are forwarded, so a cold volume can be refused", async () => {
  const inner = stub(healthy({ volumeWarm: false }));
  const gated = withReadiness(inner, { requireVolumeWarm: true });

  await assert.rejects(() => gated.scanChunk(SCAN, "chunk-1:1"), WorkerNotReadyError);
  assert.deepEqual(inner.calls, ["health"]);
});

/* -------------------------------------------------------------- preflight */

test("preflight refuses an unready worker before any state changes", async () => {
  const inner = stub(healthy({ asrRemote: false }));
  const preflight = preflightWorker(inner);

  await assert.rejects(
    () => preflight(),
    (error: unknown) =>
      error instanceof WorkerNotReadyError && /remote ASR/.test(error.message),
  );
  assert.deepEqual(inner.calls, ["health"]);
});

test("preflight resolves against a ready worker without dispatching", async () => {
  const inner = stub(healthy());
  const preflight = preflightWorker(inner);

  await preflight();
  assert.deepEqual(inner.calls, ["health"]);
});
