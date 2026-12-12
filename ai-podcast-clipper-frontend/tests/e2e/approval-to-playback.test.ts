/**
 * End-to-end offline: the approval gate, the local render queue and playback,
 * chained through ONE shared in-memory store.
 *
 * The per-module tests prove each piece against its own fixture. This proves the
 * seam the operator actually relies on: a candidate that is not explicitly
 * APPROVED can never render; an approved one renders to a verified clip whose key
 * becomes playable; and a render that fails never becomes a playable clip. The
 * real `createRenderQueueService` and `createPlaybackService` run unmodified.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { QueueJob } from "../../src/lib/pipeline/render-queue.ts";
import type {
  RenderEnvironment,
  RenderSourceShape,
} from "../../src/lib/pipeline/render-preflight.ts";
import type { TimedWord } from "../../src/lib/pipeline/types.ts";
import { createRenderQueueService } from "../../src/server/render-queue-service.ts";
import type { RenderQueueServicePorts } from "../../src/server/render-queue-service.ts";
import type {
  EnqueueResult,
  RenderQueueStore,
} from "../../src/server/render-queue-store.ts";
import type { RenderCompletionProof } from "../../src/server/render-job-store.ts";
import { createPlaybackService } from "../../src/server/playback-service.ts";
import type { PrismaClient } from "@prisma/client";

const NOW = 10_000;
const ROOMY = 4 * 1024 * 1024 * 1024;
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

interface CandidateRow {
  id: string;
  sourceId: string;
  userId: string;
  chunkId: string;
  status: string;
  startSec: number;
  endSec: number;
  userStartSec: number | null;
  userEndSec: number | null;
}

interface JobRow {
  id: string;
  candidateId: string;
  status: string;
  attempts: number;
  startedAt: number | null;
  outputKey: string | null;
}

/** One store satisfying both the render-queue ports and the playback read. */
class SharedStore implements RenderQueueStore {
  readonly candidates = new Map<string, CandidateRow>();
  readonly jobs: JobRow[] = [];
  private seq = 0;

  addCandidate(row: CandidateRow): void {
    this.candidates.set(row.id, row);
  }

  private asJob(row: JobRow): QueueJob {
    const candidate = this.candidates.get(row.candidateId)!;
    return {
      id: row.id,
      status: row.status as QueueJob["status"],
      attempts: row.attempts,
      createdAt: Number.parseInt(row.id.replace(/\D/g, ""), 10) || NOW,
      startedAt: row.startedAt,
      candidateId: row.candidateId,
      sourceId: candidate.sourceId,
      startSec: candidate.startSec,
      endSec: candidate.endSec,
    };
  }

  async enqueueApproved(input: {
    candidateId: string;
    userId: string;
  }): Promise<EnqueueResult> {
    const candidate = this.candidates.get(input.candidateId);
    if (candidate === undefined || candidate.userId !== input.userId) {
      return { ok: false, code: "CANDIDATE_NOT_FOUND", message: "missing" };
    }
    if (candidate.status !== "APPROVED") {
      return {
        ok: false,
        code: "NOT_APPROVED",
        message: `Candidate is ${candidate.status}.`,
      };
    }
    // Consume the approval exactly once, mirroring the store's CAS.
    candidate.status = "RENDERED";
    const job: JobRow = {
      id: `job-${(this.seq += 1)}`,
      candidateId: candidate.id,
      status: "QUEUED",
      attempts: 0,
      startedAt: null,
      outputKey: null,
    };
    this.jobs.push(job);
    return {
      ok: true,
      jobId: job.id,
      candidateId: candidate.id,
      startSec: candidate.startSec,
      endSec: candidate.endSec,
    };
  }

  async list(): Promise<QueueJob[]> {
    return this.jobs
      .filter((job) => job.status === "QUEUED" || job.status === "RENDERING")
      .map((job) => this.asJob(job));
  }
  async recoverStale(): Promise<number> {
    return 0;
  }
  async nextJob(): Promise<QueueJob | null> {
    const job = this.jobs.find((entry) => entry.status === "QUEUED");
    return job === undefined ? null : this.asJob(job);
  }
  async begin(id: string): Promise<boolean> {
    const job = this.jobs.find((entry) => entry.id === id);
    if (job === undefined || job.status !== "QUEUED") return false;
    job.status = "RENDERING";
    job.attempts += 1;
    job.startedAt = NOW;
    return true;
  }
  async complete(id: string, proof: RenderCompletionProof): Promise<boolean> {
    const job = this.jobs.find((entry) => entry.id === id);
    if (job === undefined || job.status !== "RENDERING") return false;
    job.status = "DONE";
    job.outputKey = proof.outputKey;
    return true;
  }
  async fail(id: string, message: string): Promise<boolean> {
    const job = this.jobs.find((entry) => entry.id === id);
    if (job === undefined) return false;
    job.status = "FAILED";
    const candidate = this.candidates.get(job.candidateId);
    if (candidate !== undefined && candidate.status === "RENDERED") {
      candidate.status = "RENDER_FAILED";
    }
    void message;
    return true;
  }

  /** The minimal Prisma surface `createPlaybackService` uses. */
  playbackDb(): PrismaClient {
    const store = this;
    return {
      candidate: {
        async findFirst(args: { where: { id: string; source: { userId: string } } }) {
          const candidate = store.candidates.get(args.where.id);
          if (candidate === undefined || candidate.userId !== args.where.source.userId) {
            return null;
          }
          const done = store.jobs
            .filter((job) => job.candidateId === candidate.id && job.status === "DONE")
            .sort((a, b) => b.id.localeCompare(a.id));
          return {
            id: candidate.id,
            renderJobs: done.slice(0, 1).map((job) => ({ outputKey: job.outputKey })),
          };
        },
      },
    } as unknown as PrismaClient;
  }
}

function candidate(overrides: Partial<CandidateRow> = {}): CandidateRow {
  return {
    id: "candidate-1",
    sourceId: "source-1",
    userId: "user-1",
    chunkId: "chunk-1",
    status: "APPROVED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
    ...overrides,
  };
}

function harness(store: SharedStore, uploadError?: Error) {
  const service = createRenderQueueService({
    store,
    async loadCandidate(candidateId) {
      return store.candidates.get(candidateId) ?? null;
    },
    async loadSource() {
      return UPLOAD_SOURCE;
    },
    async loadWords() {
      return WORDS;
    },
    async presignSource() {
      return "https://b2.test/signed/source.mp4";
    },
    async render(input) {
      return {
        outputPath: "C:/tmp/clip.mp4",
        renderDir: "C:/tmp",
        captionsPath: "C:/tmp/captions.ass",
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
      if (uploadError !== undefined) throw uploadError;
      return {
        key: "clips/source-1/candidate-1/job-1.mp4",
        bytes: 1_000,
        sha256: "abc",
        artifactId: "artifact-1",
        cleanup: { dir: "C:/tmp", removed: true, reason: "removed" },
      };
    },
    environment: () => HEALTHY,
    freeBytes: () => ROOMY,
    now: () => NOW,
  });

  const signedKeys: string[] = [];
  const playback = createPlaybackService({
    db: store.playbackDb(),
    async presign(key) {
      signedKeys.push(key);
      return `https://signed.example/${encodeURIComponent(key)}?sig=x`;
    },
    expiresInSec: 3600,
  });

  return { service, playback, signedKeys };
}

describe("approval -> render -> playback", () => {
  it("refuses to render a candidate that was never approved", async () => {
    const store = new SharedStore();
    store.addCandidate(candidate({ status: "PROPOSED" }));
    const { service } = harness(store);

    const result = await service.enqueue({ candidateId: "candidate-1", userId: "user-1" });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "NOT_APPROVED");
    assert.equal(store.jobs.length, 0);
  });

  it("refuses a rejected candidate", async () => {
    const store = new SharedStore();
    store.addCandidate(candidate({ status: "REJECTED" }));
    const { service } = harness(store);

    const result = await service.enqueue({ candidateId: "candidate-1", userId: "user-1" });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "NOT_APPROVED");
  });

  it("renders an approved candidate and makes the clip playable, exposing no key", async () => {
    const store = new SharedStore();
    store.addCandidate(candidate());
    const { service, playback, signedKeys } = harness(store);

    const enqueued = await service.enqueue({ candidateId: "candidate-1", userId: "user-1" });
    assert.equal(enqueued.ok, true);
    if (!enqueued.ok) return;
    assert.equal(enqueued.run.kind, "rendered");
    assert.equal(store.candidates.get("candidate-1")?.status, "RENDERED");
    const doneJob = store.jobs.find((job) => job.status === "DONE");
    assert.ok(doneJob?.outputKey);

    const play = await playback.getUrl({ candidateId: "candidate-1", userId: "user-1" });
    assert.equal(play.ok, true);
    if (play.ok) {
      assert.match(play.url, /^https:\/\/signed\.example\//);
      assert.doesNotMatch(JSON.stringify(play), /clips\/source-1/);
    }
    assert.deepEqual(signedKeys, [doneJob!.outputKey]);
  });

  it("a failed upload leaves the clip unplayable", async () => {
    const store = new SharedStore();
    store.addCandidate(candidate());
    const { service, playback } = harness(store, new Error("B2 unavailable"));

    const enqueued = await service.enqueue({ candidateId: "candidate-1", userId: "user-1" });
    assert.equal(enqueued.ok, true);
    if (!enqueued.ok) return;
    assert.equal(enqueued.run.kind, "failed");
    assert.equal(store.candidates.get("candidate-1")?.status, "RENDER_FAILED");
    assert.equal(store.jobs.some((job) => job.status === "DONE"), false);

    const play = await playback.getUrl({ candidateId: "candidate-1", userId: "user-1" });
    assert.equal(play.ok, false);
    if (!play.ok) assert.equal(play.code, "NOT_RENDERED");
  });

  it("another user cannot play the clip", async () => {
    const store = new SharedStore();
    store.addCandidate(candidate());
    const { service, playback } = harness(store);
    await service.enqueue({ candidateId: "candidate-1", userId: "user-1" });

    const play = await playback.getUrl({ candidateId: "candidate-1", userId: "intruder" });
    assert.equal(play.ok, false);
    if (!play.ok) assert.equal(play.code, "CANDIDATE_NOT_FOUND");
  });
});
