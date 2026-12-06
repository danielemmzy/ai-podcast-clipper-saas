/**
 * The automatic source trim, wired to a fake database and a recording store.
 *
 * What is worth proving here is not the ranking — that belongs to
 * `second-pass.test.ts` — but that the trim refuses the states it must, writes
 * through the same transactional `saveSelection`, audits once, and never claims
 * to have written more than the store accepted.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createFinalizeService } from "../../src/server/finalize-service.ts";

const SOURCE_ID = "source-1";

function chunkRow(index: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `chunk-${index}`,
    index,
    startSec: index * 600,
    endSec: (index + 1) * 600,
    status: "COMPLETED",
    transcriptKey: `chunks/${index}/transcript.json`,
    transcriptHash: "hash",
    wordCount: 100,
    verifiedAt: new Date(1_700_000_000_000),
    draftedAt: new Date(1_700_000_100_000),
    ...overrides,
  };
}

function evidenceRow(index: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `candidate-${index}`,
    chunkId: `chunk-${index}`,
    startSec: index * 600 + 30,
    endSec: index * 600 + 60,
    hook: "a hook",
    title: "a title",
    description: "a self-contained description",
    category: "dramatic",
    status: "PROPOSED",
    scores: {
      transcript: 0.8,
      audio: 0.5,
      visual: 0.3,
      chat: 0,
      modelConfidence: 0.7,
      briefMatch: 0.5,
      total: 0.7,
    },
    evidence: { transcript: "quoted" },
    ...overrides,
  };
}

interface Harness {
  service: ReturnType<typeof createFinalizeService>;
  saves: unknown[];
  audits: unknown[];
}

function harness(options: {
  source?: Record<string, unknown> | null;
  chunks?: Record<string, unknown>[];
  evidence?: Record<string, unknown>[];
  saveOk?: boolean;
  saveAccepted?: number;
  saveDropped?: number;
}): Harness {
  const saves: unknown[] = [];
  const audits: unknown[] = [];
  const chunks = options.chunks ?? [chunkRow(0), chunkRow(1)];
  const evidence = options.evidence ?? [evidenceRow(0), evidenceRow(1)];

  const db = {
    source: {
      findUnique: async () =>
        options.source === null
          ? null
          : {
              id: SOURCE_ID,
              status: "REVIEW",
              durationSec: 3600,
              targetClips: 5,
              minClipSec: 20,
              maxClipSec: 45,
              maxPerChunk: 3,
              maxCandidates: 40,
              brief: null,
              ...options.source,
            },
    },
    chunk: {
      findMany: async () => chunks,
    },
    candidate: {
      count: async () => evidence.length,
      findMany: async () => evidence,
    },
  };

  const service = createFinalizeService({
    db: db as never,
    saveSelection: async (input) => {
      saves.push(input);
      return options.saveOk === false
        ? ({ ok: false, code: "SOURCE_NOT_FOUND", message: "refused" } as never)
        : ({
            ok: true,
            accepted: options.saveAccepted ?? 2,
            dropped: options.saveDropped ?? 0,
            replacedChunks: ["chunk-0", "chunk-1"],
            remaining: 38,
          } as never);
    },
    audit: async (event) => {
      audits.push(event);
    },
  });

  return { service, saves, audits };
}

describe("finalize service", () => {
  it("trims a fully drafted source and writes through saveSelection", async () => {
    const { service, saves, audits } = harness({});

    const outcome = await service.finalizeSource(SOURCE_ID);

    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.accepted, 2);
    assert.equal(saves.length, 1);
    assert.equal(audits.length, 1);
    const audit = audits[0] as { action: string; actor: string };
    assert.equal(audit.action, "candidates.finalized");
    assert.equal(audit.actor, "system:finalize");
  });

  it("reports the target it ranked against", async () => {
    const { service } = harness({ source: { targetClips: 6 } });
    const outcome = await service.finalizeSource(SOURCE_ID);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.ok === true && outcome.target, 6);
  });

  it("refuses a source that does not exist", async () => {
    const { service, saves } = harness({ source: null });
    const outcome = await service.finalizeSource(SOURCE_ID);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.code, "SOURCE_NOT_FOUND");
    assert.equal(saves.length, 0);
  });

  it("refuses a source that is still scanning, with no write", async () => {
    const { service, saves } = harness({ source: { status: "SCANNING" } });
    const outcome = await service.finalizeSource(SOURCE_ID);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.code, "SOURCE_BUSY");
    assert.equal(saves.length, 0);
  });

  it("refuses while a chunk still owes a draft, and names it", async () => {
    const { service, saves } = harness({
      chunks: [chunkRow(0), chunkRow(1, { draftedAt: null })],
    });
    const outcome = await service.finalizeSource(SOURCE_ID);
    assert.equal(outcome.ok, false);
    if (outcome.ok === false) {
      assert.equal(outcome.code, "CHUNKS_PENDING");
      assert.deepEqual(outcome.pendingChunkIds, ["chunk-1"]);
    }
    assert.equal(saves.length, 0);
  });

  it("refuses when no proposal was ever stored", async () => {
    const { service } = harness({ evidence: [] });
    const outcome = await service.finalizeSource(SOURCE_ID);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.code, "NO_EVIDENCE");
  });

  it("reports a refused write instead of claiming success", async () => {
    const { service, audits } = harness({ saveOk: false });
    const outcome = await service.finalizeSource(SOURCE_ID);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.code, "SAVE_FAILED");
    assert.equal(audits.length, 0);
  });

  it("never reports more written rows than the store accepted", async () => {
    const { service } = harness({ saveAccepted: 1, saveDropped: 1 });
    const outcome = await service.finalizeSource(SOURCE_ID);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.ok === true && outcome.accepted, 1);
    assert.equal(outcome.ok === true && outcome.dropped, 1);
  });
});
