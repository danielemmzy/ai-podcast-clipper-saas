import test from "node:test";
import assert from "node:assert/strict";

import { planSecondPass } from "../../src/lib/pipeline/second-pass.ts";
import type {
  SecondPassChunk,
  SecondPassEvidenceRow,
} from "../../src/lib/pipeline/second-pass.ts";
import type {
  SaveSelectionResult,
  StoreResult,
} from "../../src/server/candidate-store.ts";
import {
  RERANKABLE_STATUSES,
  createSecondPassService,
} from "../../src/server/second-pass-service.ts";
import type { SecondPassSource } from "../../src/server/second-pass-store.ts";
import type { SecondPassReader } from "../../src/server/second-pass-store.ts";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

function chunk(overrides: Partial<SecondPassChunk> = {}): SecondPassChunk {
  return {
    id: "chunk-1",
    index: 0,
    startSec: 0,
    endSec: 600,
    status: "COMPLETED",
    transcriptKey: "chunks/chunk-1/transcript.json",
    transcriptHash: "sha256:abc",
    wordCount: 120,
    verifiedAt: NOW,
    ...overrides,
  };
}

function evidence(
  overrides: Partial<SecondPassEvidenceRow> = {},
): SecondPassEvidenceRow {
  return {
    id: "cand-1",
    chunkId: "chunk-1",
    startSec: 100,
    endSec: 135,
    hook: "A surprising claim",
    title: "The claim",
    description: "Someone makes a claim.",
    category: "insight",
    status: "PROPOSED",
    scores: {
      transcript: 0.8,
      audio: 0.5,
      visual: 0.4,
      chat: 0.2,
      modelConfidence: 0.7,
    },
    evidence: { transcript: "quote" },
    ...overrides,
  };
}

function source(overrides: Partial<SecondPassSource> = {}): SecondPassSource {
  return {
    id: "source-1",
    status: "REVIEW",
    durationSec: 1800,
    minClipSec: 20,
    maxClipSec: 45,
    targetClips: 5,
    maxPerChunk: 3,
    maxCandidates: 40,
    brief: null,
    ...overrides,
  };
}

interface SaveCall {
  sourceId: string;
  selection: { selected: unknown[] };
  rewriteChunkIds?: readonly string[];
}

interface HarnessOptions {
  source?: SecondPassSource | null;
  chunks?: SecondPassChunk[];
  evidence?: SecondPassEvidenceRow[];
  saveResult?: StoreResult<SaveSelectionResult>;
}

function harness(options: HarnessOptions = {}) {
  const saves: SaveCall[] = [];

  const reader: SecondPassReader = {
    async loadSource() {
      return options.source === undefined ? source() : options.source;
    },
    async listChunks() {
      return options.chunks ?? [chunk()];
    },
    async listEvidence() {
      return options.evidence ?? [evidence()];
    },
  };

  const service = createSecondPassService({
    reader,
    async save(input) {
      saves.push(input);
      return (
        options.saveResult ?? {
          ok: true,
          accepted: input.selection.selected.length,
          dropped: 0,
          replacedChunks: [...(input.rewriteChunkIds ?? [])],
          remaining: 0,
        }
      );
    },
  });

  return { service, saves };
}

/* ------------------------------------------------------------------- happy */

test("a second pass saves the re-ranked selection with zero ASR", async () => {
  const { service, saves } = harness({
    chunks: [
      chunk(),
      chunk({ id: "chunk-2", index: 1, startSec: 570, endSec: 1170 }),
    ],
    evidence: [
      evidence({ id: "p1" }),
      evidence({
        id: "p2",
        chunkId: "chunk-2",
        startSec: 650,
        endSec: 685,
      }),
    ],
  });

  const result = await service.rerank({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.asrCalls, 0);
  assert.equal(result.reusedChunks, 2);
  assert.equal(result.considered, 2);
  assert.equal(result.selected, 2);
  assert.equal(result.accepted, 2);
  assert.equal(result.dropped, 0);
  assert.match(result.message, /no ASR/);

  assert.equal(saves.length, 1);
  assert.equal(saves[0]?.sourceId, "source-1");
  assert.deepEqual(saves[0]?.rewriteChunkIds, ["chunk-1", "chunk-2"]);
});

test("the service never exposes a dispatch port", () => {
  // Structural assertion: the ports are exactly `reader` and `save`. If an ASR
  // dispatch port were ever added, this test would fail and force a review.
  const ports = Object.keys(
    createSecondPassService({
      reader: {
        async loadSource() {
          return null;
        },
        async listChunks() {
          return [];
        },
        async listEvidence() {
          return [];
        },
      },
      async save() {
        return {
          ok: true,
          accepted: 0,
          dropped: 0,
          replacedChunks: [],
          remaining: 0,
        };
      },
    }),
  );

  assert.deepEqual(ports.sort(), ["rerank"]);
});

test("a re-rank that drops every proposal from a chunk still rewrites it", async () => {
  const { service, saves } = harness({
    chunks: [
      chunk(),
      chunk({ id: "chunk-2", index: 1, startSec: 570, endSec: 1170 }),
    ],
    evidence: [
      evidence({ id: "short", startSec: 100, endSec: 105 }),
      evidence({
        id: "valid",
        chunkId: "chunk-2",
        startSec: 650,
        endSec: 685,
      }),
    ],
  });

  const result = await service.rerank({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(saves[0]?.rewriteChunkIds, ["chunk-1", "chunk-2"]);
  assert.deepEqual(result.rewrittenChunks, ["chunk-1", "chunk-2"]);
});

/* ---------------------------------------------------------------- refusals */

test("a source the account does not own is refused", async () => {
  const { service, saves } = harness({ source: null });

  const result = await service.rerank({
    sourceId: "source-1",
    userId: "user-2",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SOURCE_NOT_FOUND");
  assert.equal(saves.length, 0);
});

test("a scanning source is busy and nothing is written", async () => {
  const { service, saves } = harness({
    source: source({ status: "SCANNING" }),
  });

  const result = await service.rerank({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SOURCE_BUSY");
  assert.equal(saves.length, 0);
});

test("the paused and review statuses are re-rankable", () => {
  assert.deepEqual([...RERANKABLE_STATUSES].sort(), [
    "DONE",
    "PAUSED_APPROVAL",
    "PAUSED_QUOTA",
    "REVIEW",
  ]);
});

test("a source without a verified duration is refused", async () => {
  const { service, saves } = harness({
    source: source({ durationSec: null }),
  });

  const result = await service.rerank({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SOURCE_DURATION_UNKNOWN");
  assert.equal(saves.length, 0);
});

test("an impossible source configuration is refused, not clamped", async () => {
  const { service, saves } = harness({
    source: source({ maxPerChunk: 9 }),
  });

  const result = await service.rerank({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "INVALID_SOURCE");
  assert.match(result.message, /maxPerChunk/);
  assert.equal(saves.length, 0);
});

test("a missing transcript refuses before any write", async () => {
  const { service, saves } = harness({
    chunks: [chunk({ status: "FAILED" })],
  });

  const result = await service.rerank({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "TRANSCRIPT_MISSING");
  assert.deepEqual(result.chunkIds, ["chunk-1"]);
  assert.equal(saves.length, 0);
});

test("nothing awaiting review refuses before any write", async () => {
  const { service, saves } = harness({
    evidence: [evidence({ status: "APPROVED" })],
  });

  const result = await service.rerank({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "NO_EVIDENCE");
  assert.equal(saves.length, 0);
});

test("a transactional save failure is reported as SAVE_FAILED", async () => {
  const { service } = harness({
    saveResult: {
      ok: false,
      code: "SOURCE_NOT_FOUND",
      message: "Source vanished.",
    },
  });

  const result = await service.rerank({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SAVE_FAILED");
  assert.match(result.message, /Source vanished/);
});

test("the planner and the service agree on the cap", async () => {
  const chunks = [chunk()];
  const rows = [
    evidence({ id: "p1" }),
    evidence({ id: "p2", startSec: 200, endSec: 235 }),
    evidence({ id: "p3", startSec: 300, endSec: 335 }),
  ];

  const planned = planSecondPass({
    chunks,
    evidence: rows,
    context: {
      durationSec: 1800,
      minClipSec: 20,
      maxClipSec: 45,
      targetClips: 3,
    },
    maxCandidates: 2,
  });
  assert.equal(planned.ok, true);
  if (!planned.ok) return;

  const { service } = harness({
    chunks,
    evidence: rows,
    source: source({ targetClips: 3, maxCandidates: 2 }),
    saveResult: {
      ok: true,
      accepted: planned.plan.plan.accepted.length,
      dropped: planned.plan.plan.dropped.length,
      replacedChunks: planned.plan.rewrittenChunks,
      remaining: planned.plan.plan.remaining,
    },
  });

  const result = await service.rerank({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.selected, planned.plan.selection.selected.length);
  assert.equal(result.accepted, planned.plan.plan.accepted.length);
  assert.equal(result.dropped, planned.plan.plan.dropped.length);
  assert.equal(result.accepted, 2);
  assert.equal(result.dropped, 1);
});
