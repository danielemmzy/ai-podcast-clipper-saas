/**
 * End-to-end offline: a verified chunk becomes ranked candidates, the source is
 * trimmed to its shortlist, and an operator approval survives a re-trim.
 *
 * Unlike the per-module tests, this chains the real `createDraftService` and
 * `createFinalizeService` over ONE in-memory database and ONE shared
 * `saveSelection`, so a drift in the seam between them (field names, cap rules,
 * which rows a rewrite deletes) fails here rather than in production. Every
 * external effect is a fake: no Neon, no B2, no Gemini, no FFmpeg.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PrismaClient } from "@prisma/client";

import type { CandidateDraft } from "../../src/lib/contracts.ts";
import { planCandidateWrites } from "../../src/lib/pipeline/candidates.ts";
import { createDraftService } from "../../src/server/draft-service.ts";
import type { ObjectReader } from "../../src/server/draft-service.ts";
import { createFinalizeService } from "../../src/server/finalize-service.ts";
import type { DiscoveryClient } from "../../src/lib/pipeline/discovery.ts";
import type { SelectionResult } from "../../src/lib/pipeline/selection.ts";

const CHUNK_START = 600;
const CHUNK_END = 1200;

interface ChunkRow {
  id: string;
  sourceId: string;
  index: number;
  startSec: number;
  endSec: number;
  status: string;
  transcriptKey: string | null;
  transcriptHash: string | null;
  wordCount: number | null;
  observationsKey: string | null;
  verifiedAt: Date | null;
  draftedAt: Date | null;
  draftError: string | null;
}

interface CandidateRow {
  id: string;
  sourceId: string;
  chunkId: string;
  startSec: number;
  endSec: number;
  hook: string;
  title: string;
  description: string;
  category: string;
  score: number;
  scores: Record<string, unknown>;
  evidence: Record<string, unknown>;
  status: string;
  rank: number | null;
}

interface SourceRow {
  id: string;
  status: string;
  durationSec: number;
  targetClips: number;
  minClipSec: number;
  maxClipSec: number;
  maxPerChunk: number;
  maxCandidates: number;
  brief: string | null;
  category: string | null;
}

interface State {
  chunk: ChunkRow;
  source: SourceRow;
  candidates: Map<string, CandidateRow>;
}

function makeDb(state: State) {
  let seq = 0;

  const chunkSelect = () => state.chunk;
  const db = {
    chunk: {
      async findUnique() {
        return state.chunk;
      },
      async findMany() {
        return [state.chunk];
      },
      async update({ data }: { data: Partial<ChunkRow> }) {
        state.chunk = { ...state.chunk, ...data };
        return state.chunk;
      },
    },
    source: {
      async findUnique() {
        return state.source;
      },
    },
    candidate: {
      async count({
        where,
      }: {
        where: { sourceId?: string; chunkId?: { not?: string } };
      }) {
        let rows = [...state.candidates.values()];
        if (where.sourceId !== undefined) {
          rows = rows.filter((row) => row.sourceId === where.sourceId);
        }
        if (where.chunkId?.not !== undefined) {
          rows = rows.filter((row) => row.chunkId !== where.chunkId?.not);
        }
        return rows.length;
      },
      async findMany({ where }: { where: { sourceId: string } }) {
        return [...state.candidates.values()].filter(
          (row) => row.sourceId === where.sourceId,
        );
      },
    },
  } as unknown as PrismaClient;

  // Real cap logic, mirrored from candidate-store.saveSelection: a rewrite
  // deletes only PROPOSED rows of the chunks it replaces and never an approval.
  async function saveSelection(input: {
    sourceId: string;
    selection: Pick<SelectionResult, "selected">;
    rewriteChunkIds: readonly string[];
  }) {
    const rewritten = [
      ...new Set([
        ...input.selection.selected.map((c) => c.chunkId),
        ...input.rewriteChunkIds,
      ]),
    ];
    const existingOutside = [...state.candidates.values()].filter(
      (row) =>
        row.sourceId === input.sourceId && !rewritten.includes(row.chunkId),
    ).length;
    const plan = planCandidateWrites(input.selection, {
      existingOutsideChunks: existingOutside,
      max: state.source.maxCandidates,
    });

    for (const [id, row] of state.candidates) {
      if (rewritten.includes(row.chunkId) && row.status === "PROPOSED") {
        state.candidates.delete(id);
      }
    }
    for (const row of plan.accepted) {
      const id = `cand-${(seq += 1)}`;
      state.candidates.set(id, {
        id,
        sourceId: input.sourceId,
        chunkId: row.chunkId,
        startSec: row.startSec,
        endSec: row.endSec,
        hook: row.hook,
        title: row.title,
        description: row.description,
        category: row.category,
        score: row.score,
        scores: row.scores as unknown as Record<string, unknown>,
        evidence: row.evidence,
        status: "PROPOSED",
        rank: row.rank,
      });
    }

    return {
      ok: true as const,
      accepted: plan.accepted.length,
      dropped: plan.dropped.length,
      replacedChunks: rewritten,
      remaining: plan.remaining,
    };
  }

  return { db, saveSelection, chunkSelect };
}

function transcriptJson() {
  const words = Array.from({ length: 12 }, (_, index) => ({
    word: `w${index}`,
    start: CHUNK_START + index + 1,
    end: CHUNK_START + index + 1.5,
  }));
  return JSON.stringify({
    chunkId: "chunk-1",
    sourceId: "source-1",
    startSec: CHUNK_START,
    endSec: CHUNK_END,
    words,
  });
}

function observationsJson() {
  return JSON.stringify({
    chunkId: "chunk-1",
    sceneCuts: [CHUNK_START + 100],
    loudness: [{ atSec: CHUNK_START + 100, rmsDbfs: -12 }],
  });
}

function draft(
  startSec: number,
  endSec: number,
  title: string,
): CandidateDraft {
  return {
    startSec,
    endSec,
    hook: `${title} hook`,
    title,
    description: `${title} description with a full arc.`,
    category: "story",
    signals: { transcript: 0.7, audio: 0.5, visual: 0.1, chat: 0, modelConfidence: 0.7 },
    confidence: 0.7,
    evidence: { transcript: "a complete thought" },
  };
}

function fakeDiscovery(candidates: CandidateDraft[]): DiscoveryClient {
  return {
    model: "gemini-3-flash-preview",
    exhausted: false,
    retryAfterSec: null,
    async discover(context) {
      return {
        chunkId: context.chunkId,
        model: "gemini-3-flash-preview",
        candidates,
        dropped: [],
      };
    },
  };
}

function reader(transcript: string, observations: string): ObjectReader {
  return {
    async readText(key: string) {
      if (key.endsWith("transcript.json")) return transcript;
      if (key.endsWith("observations.json")) return observations;
      throw new Error(`unexpected key ${key}`);
    },
  };
}

function initialState(): State {
  return {
    chunk: {
      id: "chunk-1",
      sourceId: "source-1",
      index: 0,
      startSec: CHUNK_START,
      endSec: CHUNK_END,
      status: "COMPLETED",
      transcriptKey: "sources/source-1/chunks/0/transcript.json",
      transcriptHash: "hash",
      wordCount: 12,
      observationsKey: "sources/source-1/chunks/0/observations.json",
      verifiedAt: new Date("2026-01-01T00:00:00.000Z"),
      draftedAt: null,
      draftError: null,
    },
    source: {
      id: "source-1",
      status: "SCANNING",
      durationSec: 3600,
      targetClips: 5,
      minClipSec: 20,
      maxClipSec: 45,
      maxPerChunk: 3,
      maxCandidates: 40,
      brief: null,
      category: null,
    },
    candidates: new Map(),
  };
}

describe("draft -> finalize workflow", () => {
  it("drafts a verified chunk into PROPOSED rows and marks it drafted", async () => {
    const state = initialState();
    const { db, saveSelection } = makeDb(state);

    const service = createDraftService({
      db,
      objects: reader(transcriptJson(), observationsJson()),
      resolveDiscovery: () =>
        fakeDiscovery([
          draft(CHUNK_START + 200, CHUNK_START + 230, "First"),
          draft(CHUNK_START + 420, CHUNK_START + 450, "Second"),
        ]),
      saveSelection,
    });

    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, true);
    assert.ok(state.candidates.size >= 1, "candidates were persisted");
    for (const row of state.candidates.values()) {
      assert.equal(row.status, "PROPOSED");
      assert.equal(row.chunkId, "chunk-1");
    }
    assert.notEqual(state.chunk.draftedAt, null, "chunk is marked drafted");
    assert.equal(state.chunk.draftError, null);
  });

  it("is idempotent: drafting twice does not duplicate PROPOSED rows", async () => {
    const state = initialState();
    const { db, saveSelection } = makeDb(state);
    const service = createDraftService({
      db,
      objects: reader(transcriptJson(), observationsJson()),
      resolveDiscovery: () =>
        fakeDiscovery([
          draft(CHUNK_START + 200, CHUNK_START + 230, "First"),
          draft(CHUNK_START + 420, CHUNK_START + 450, "Second"),
        ]),
      saveSelection,
    });

    const first = await service.draftChunk("chunk-1");
    const countAfterFirst = state.candidates.size;
    const second = await service.draftChunk("chunk-1");

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(
      state.candidates.size,
      countAfterFirst,
      "a retry replaces the chunk's PROPOSED rows instead of adding more",
    );
  });

  it("finalizes a fully drafted source and preserves an approval across re-trims", async () => {
    const state = initialState();
    const { db, saveSelection } = makeDb(state);

    const draftService = createDraftService({
      db,
      objects: reader(transcriptJson(), observationsJson()),
      resolveDiscovery: () =>
        fakeDiscovery([
          draft(CHUNK_START + 200, CHUNK_START + 230, "First"),
          draft(CHUNK_START + 420, CHUNK_START + 450, "Second"),
          draft(CHUNK_START + 520, CHUNK_START + 550, "Third"),
        ]),
      saveSelection,
    });
    const drafted = await draftService.draftChunk("chunk-1");
    assert.equal(drafted.ok, true);

    // The scan advances the source to REVIEW; only then may it be finalized.
    state.source.status = "REVIEW";

    const finalizeService = createFinalizeService({ db, saveSelection });
    const first = await finalizeService.finalizeSource("source-1");
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.ok(first.accepted <= state.source.targetClips);

    const ranked = [...state.candidates.values()];
    assert.ok(ranked.length >= 1);
    // Every stored candidate is ranked and inside its chunk.
    for (const row of ranked) {
      assert.equal(row.status, "PROPOSED");
      assert.ok(row.rank !== null && row.rank >= 1);
      assert.ok(row.startSec >= CHUNK_START && row.endSec <= CHUNK_END);
    }

    // The operator approves the top candidate.
    const top = [...state.candidates.values()].sort(
      (a, b) => (a.rank ?? 0) - (b.rank ?? 0),
    )[0]!;
    top.status = "APPROVED";
    const approvedId = top.id;

    // A re-trim re-ranks the remaining PROPOSED rows and must never delete the
    // approval.
    const second = await finalizeService.finalizeSource("source-1");
    assert.equal(second.ok, true);

    const after = [...state.candidates.values()];
    const approvedAfter = after.find((row) => row.id === approvedId);
    assert.ok(approvedAfter !== undefined, "the approval survived the re-trim");
    assert.equal(approvedAfter?.status, "APPROVED");
    // No duplicate of the approved row was created.
    assert.equal(
      after.filter((row) => row.status === "APPROVED").length,
      1,
      "re-trimming does not duplicate the approval",
    );
  });

  it("refuses to finalize while a verified chunk still owes a draft", async () => {
    const state = initialState();
    const { db, saveSelection } = makeDb(state);
    state.source.status = "REVIEW";
    // The chunk is verified but has never been drafted.
    assert.equal(state.chunk.draftedAt, null);

    const finalizeService = createFinalizeService({ db, saveSelection });
    const outcome = await finalizeService.finalizeSource("source-1");
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.code, "CHUNKS_PENDING");
  });
});
