import test from "node:test";
import assert from "node:assert/strict";

import type { QueueJob } from "../../src/lib/pipeline/render-queue.ts";
import type {
  RenderEnvironment,
  RenderSourceShape,
} from "../../src/lib/pipeline/render-preflight.ts";
import type { TimedWord } from "../../src/lib/pipeline/types.ts";
import { createRenderQueueService } from "../../src/server/render-queue-service.ts";
import type {
  RenderCandidateRecord,
  RenderQueueServicePorts,
} from "../../src/server/render-queue-service.ts";
import type {
  EnqueueResult,
  RenderQueueStore,
} from "../../src/server/render-queue-store.ts";
import { TranscriptUnavailableError } from "../../src/server/transcript-words.ts";

const ROOMY = 4 * 1024 * 1024 * 1024;
const NOW = 10_000;

const HEALTHY: RenderEnvironment = {
  font: { ok: true },
  ffmpeg: { ok: true },
  ffprobe: { ok: true },
  freeBytes: ROOMY,
};

const UPLOAD_SOURCE: RenderSourceShape = {
  kind: "UPLOAD",
  storageMode: "PERSISTED_UPLOAD",
  originalKey: "sources/source-1/original",
};

const WORDS: TimedWord[] = [
  { word: "we", start: 100, end: 100.4 },
  { word: "shipped", start: 100.4, end: 101 },
  { word: "it", start: 101, end: 101.4 },
  { word: "and", start: 101.4, end: 101.8 },
  { word: "it", start: 101.8, end: 102.2 },
  { word: "worked", start: 102.2, end: 102.8 },
];

function approved(
  overrides: Partial<RenderCandidateRecord> = {},
): RenderCandidateRecord {
  return {
    id: "candidate-1",
    sourceId: "source-1",
    chunkId: "chunk-1",
    status: "APPROVED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
    ...overrides,
  };
}

function queuedJob(overrides: Partial<QueueJob> = {}): QueueJob {
  return {
    id: "job-1",
    status: "QUEUED",
    attempts: 0,
    createdAt: NOW,
    startedAt: null,
    candidateId: "candidate-1",
    sourceId: "source-1",
    startSec: 100,
    endSec: 130,
    ...overrides,
  };
}

class FakeStore implements RenderQueueStore {
  jobs: QueueJob[] = [];
  enqueued: string[] = [];
  begun: string[] = [];
  completed: { id: string; proof: unknown }[] = [];
  failed: { id: string; message: string }[] = [];
  enqueueResult: EnqueueResult | null = null;
  listedUserIds: Array<string | undefined> = [];

  async enqueueApproved(input: {
    candidateId: string;
    userId: string;
  }): Promise<EnqueueResult> {
    if (this.enqueueResult !== null) return this.enqueueResult;
    this.enqueued.push(input.candidateId);
    const job = queuedJob({ candidateId: input.candidateId });
    this.jobs.push(job);
    return {
      ok: true,
      jobId: job.id,
      candidateId: job.candidateId,
      startSec: job.startSec,
      endSec: job.endSec,
    };
  }

  async list(_limit?: number, userId?: string): Promise<QueueJob[]> {
    this.listedUserIds.push(userId);
    return this.jobs
      .filter((job) => job.status === "QUEUED" || job.status === "RENDERING")
      .map((job) => ({ ...job }));
  }

  async recoverStale(ids: readonly string[]): Promise<number> {
    let count = 0;
    for (const job of this.jobs) {
      if (ids.includes(job.id) && job.status === "RENDERING") {
        job.status = "QUEUED";
        count += 1;
      }
    }
    return count;
  }

  async nextJob(): Promise<QueueJob | null> {
    return this.jobs.find((job) => job.status === "QUEUED") ?? null;
  }

  async begin(id: string): Promise<boolean> {
    const job = this.jobs.find((entry) => entry.id === id);
    if (job === undefined || job.status !== "QUEUED") return false;
    job.status = "RENDERING";
    job.attempts += 1;
    job.startedAt = NOW;
    this.begun.push(id);
    return true;
  }

  async complete(id: string, proof: unknown): Promise<boolean> {
    const job = this.jobs.find((entry) => entry.id === id);
    if (job === undefined || job.status !== "RENDERING") return false;
    job.status = "DONE";
    this.completed.push({ id, proof });
    return true;
  }

  async fail(id: string, message: string): Promise<boolean> {
    const job = this.jobs.find((entry) => entry.id === id);
    if (job === undefined) return false;
    job.status = "FAILED";
    this.failed.push({ id, message });
    return true;
  }
}

interface HarnessOptions {
  store?: FakeStore;
  candidate?: RenderCandidateRecord | null;
  source?: RenderSourceShape | null;
  environment?: RenderEnvironment;
  words?: readonly TimedWord[] | Error;
  renderError?: Error;
  uploadError?: Error;
  renderGate?: Promise<void>;
  onRenderStarted?: () => void;
}

function harness(options: HarnessOptions = {}) {
  const store = options.store ?? new FakeStore();
  const calls: string[] = [];

  const ports: RenderQueueServicePorts = {
    store,
    async loadCandidate() {
      return options.candidate === undefined ? approved() : options.candidate;
    },
    async loadSource() {
      return options.source === undefined ? UPLOAD_SOURCE : options.source;
    },
    async loadWords() {
      if (options.words instanceof Error) throw options.words;
      return options.words ?? WORDS;
    },
    async presignSource() {
      calls.push("presign");
      return "https://b2.test/signed/source.mp4";
    },
    async render(input) {
      calls.push(`render:${input.renderId}`);
      options.onRenderStarted?.();
      if (options.renderGate !== undefined) await options.renderGate;
      if (options.renderError !== undefined) throw options.renderError;
      return {
        outputPath: "C:/tmp/render/job-1/clip.mp4",
        renderDir: "C:/tmp/render/job-1",
        captionsPath: "C:/tmp/render/job-1/captions.ass",
        captionFont: null,
        plan: { args: [], durationSec: 30, width: 1080, height: 1920 },
        probe: {
          formatName: "mp4",
          durationSec: 30,
          width: 1080,
          height: 1920,
          videoCodec: "h264",
          audioCodec: "aac",
          hasVideo: true,
          hasAudio: true,
        },
        bytes: 1_000,
        durationSec: 30,
        width: 1080,
        height: 1920,
      };
    },
    async upload() {
      calls.push("upload");
      if (options.uploadError !== undefined) throw options.uploadError;
      return {
        key: "clips/source-1/candidate-1/job-1.mp4",
        bytes: 1_000,
        sha256: "abc",
        artifactId: "artifact-1",
        cleanup: {
          dir: "C:/tmp/render/job-1",
          removed: true,
          reason: "removed",
        },
      };
    },
    environment: () => options.environment ?? HEALTHY,
    freeBytes: () => ROOMY,
    now: () => NOW,
  };

  return { service: createRenderQueueService(ports), store, calls };
}

/* ------------------------------------------------------------- refusals */

test("a missing font refuses before the approval is consumed", async () => {
  const { service, store, calls } = harness({
    environment: {
      ...HEALTHY,
      font: { ok: false, message: "Anton is missing" },
    },
  });

  const result = await service.enqueue({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "FONT_MISSING");
  assert.deepEqual(store.enqueued, []);
  assert.deepEqual(calls, []);
});

test("a URL source is refused with O-05 and nothing is queued", async () => {
  const { service, store } = harness({
    source: {
      kind: "YOUTUBE",
      storageMode: "EPHEMERAL_URL",
      originalKey: null,
    },
  });

  const result = await service.enqueue({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SOURCE_UNSUPPORTED");
  assert.match(result.message, /O-05/);
  assert.deepEqual(store.enqueued, []);
});

test("a Twitch source is refused for render with the same O-05 boundary", async () => {
  // URL rendering is gated pending O-05 for every URL kind, not just YouTube.
  const { service, store } = harness({
    source: {
      kind: "TWITCH",
      storageMode: "EPHEMERAL_URL",
      originalKey: null,
    },
  });

  const result = await service.enqueue({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SOURCE_UNSUPPORTED");
  assert.match(result.message, /O-05/);
  assert.deepEqual(store.enqueued, []);
});

test("a missing transcript is a typed refusal, not an uncaptioned render", async () => {
  const { service, store } = harness({
    words: new TranscriptUnavailableError("MISSING_KEY", "no transcript"),
  });

  const result = await service.enqueue({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "TRANSCRIPT_UNAVAILABLE");
  assert.deepEqual(store.enqueued, []);
});

test("a window with no speech refuses instead of rendering without captions", async () => {
  const { service, store } = harness({
    words: [{ word: "elsewhere", start: 200, end: 200.5 }],
  });

  const result = await service.enqueue({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "CAPTIONS_UNAVAILABLE");
  assert.deepEqual(store.enqueued, []);
});

test("a candidate that is not approved is refused before any work", async () => {
  const { service, store } = harness({
    candidate: approved({ status: "PROPOSED" }),
  });

  const result = await service.enqueue({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "NOT_APPROVED");
  assert.deepEqual(store.enqueued, []);
});

/* -------------------------------------------------------------- happy path */

test("enqueue consumes the approval, renders, uploads and completes in order", async () => {
  const { service, store, calls } = harness();

  const result = await service.enqueue({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.jobId, "job-1");
  assert.deepEqual(result.run, { kind: "rendered", jobId: "job-1" });
  assert.deepEqual(calls, ["presign", "render:job-1", "upload"]);
  assert.deepEqual(store.completed[0]?.proof, {
    outputKey: "clips/source-1/candidate-1/job-1.mp4",
    durationSec: 30,
    width: 1080,
    height: 1920,
  });
});

test("a render failure is recorded on the job and never completed", async () => {
  const { service, store } = harness({
    renderError: new Error("font missing at render time"),
  });

  const result = await service.enqueue({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.run.kind, "failed");
  assert.equal(store.completed.length, 0);
  assert.match(store.failed[0]?.message ?? "", /font missing/);
});

test("an upload failure fails the job rather than marking it done", async () => {
  const { service, store } = harness({
    uploadError: new Error("B2 unavailable"),
  });

  const result = await service.enqueue({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.run.kind, "failed");
  assert.equal(store.completed.length, 0);
  assert.match(store.failed[0]?.message ?? "", /B2 unavailable/);
});

/* ------------------------------------------------------------------ busy */

test("a second render while one is running is refused with QUEUE_BUSY", async () => {
  let started: () => void = () => undefined;
  let release: () => void = () => undefined;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const { service, store } = harness({
    renderGate: gate,
    onRenderStarted: started,
  });

  const first = service.enqueue({
    candidateId: "candidate-1",
    userId: "user-1",
  });
  await startedPromise;

  const second = await service.drain();
  assert.equal(second.ok, false);
  if (second.ok) return;
  assert.equal(second.code, "QUEUE_BUSY");
  assert.deepEqual(store.begun, ["job-1"]);

  release();
  const firstResult = await first;
  assert.equal(firstResult.ok, true);
});

/* ------------------------------------------------------------------ drain */

test("drain refuses before claiming when the environment is broken", async () => {
  const store = new FakeStore();
  store.jobs.push(queuedJob());
  const { service } = harness({
    store,
    environment: {
      ...HEALTHY,
      ffmpeg: { ok: false, message: "ffmpeg missing" },
    },
  });

  const result = await service.drain();

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "FFMPEG_MISSING");
  assert.deepEqual(store.begun, []);
});

test("drain renders one queued job and reports it", async () => {
  const store = new FakeStore();
  store.jobs.push(queuedJob());
  const { service } = harness({ store });

  const result = await service.drain();

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.results, [{ kind: "rendered", jobId: "job-1" }]);
  assert.deepEqual(store.begun, ["job-1"]);
  assert.equal(store.completed.length, 1);
});

test("drain and enqueue scope queue reads to the session user", async () => {
  const store = new FakeStore();
  store.jobs.push(queuedJob());
  const { service } = harness({ store });

  const drained = await service.drain(1, "user-owner");
  assert.equal(drained.ok, true);
  assert.deepEqual(store.listedUserIds, ["user-owner"]);

  store.listedUserIds.length = 0;
  const enqueued = await service.enqueue({
    candidateId: "candidate-1",
    userId: "user-second",
  });
  assert.equal(enqueued.ok, true);
  assert.deepEqual(store.listedUserIds, ["user-second"]);
});
