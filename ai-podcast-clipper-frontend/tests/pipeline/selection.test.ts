import test from "node:test";
import assert from "node:assert/strict";

import type { CandidateDraft } from "../../src/lib/contracts.ts";
import { buildLayout } from "../../src/lib/pipeline/layout.ts";
import {
  HARD_MAX_PER_CHUNK,
  MAX_TARGET_CLIPS,
  MIN_TARGET_CLIPS,
  clampTargetClips,
  selectCandidates,
} from "../../src/lib/pipeline/selection.ts";
import type {
  DraftCandidate,
  SelectionContext,
} from "../../src/lib/pipeline/selection.ts";

function draft(input: {
  id: string;
  chunkId: string;
  startSec: number;
  endSec: number;
  chunkStartSec?: number;
  chunkEndSec?: number;
  confidence?: number;
  hook?: string;
  title?: string;
  description?: string;
}): DraftCandidate {
  const confidence = input.confidence ?? 0.5;
  const candidate: CandidateDraft = {
    startSec: input.startSec,
    endSec: input.endSec,
    hook: input.hook ?? `Hook ${input.id}`,
    title: input.title ?? `Title ${input.id}`,
    description: input.description ?? `Description ${input.id}`,
    category: "story",
    signals: {
      transcript: confidence,
      audio: confidence,
      visual: confidence,
      chat: confidence,
      modelConfidence: confidence,
    },
    confidence,
    evidence: { transcript: `Evidence ${input.id}` },
  };

  return {
    id: input.id,
    chunkId: input.chunkId,
    chunkStartSec: input.chunkStartSec ?? 0,
    chunkEndSec: input.chunkEndSec ?? 7_200,
    draft: candidate,
  };
}

function context(overrides: Partial<SelectionContext> = {}): SelectionContext {
  return {
    durationSec: 7 * 3_600,
    minClipSec: 20,
    maxClipSec: 45,
    targetClips: 5,
    ...overrides,
  };
}

/** Each candidate gets its own non-overlapping chunk window. */
function spacedDrafts(
  count: number,
  options: { confidence?: number; startAt?: number; step?: number } = {},
): DraftCandidate[] {
  const startAt = options.startAt ?? 100;
  const step = options.step ?? 100;
  return Array.from({ length: count }, (_, index) => {
    const startSec = startAt + index * step;
    return draft({
      id: `c${index}`,
      chunkId: `chunk-${index}`,
      chunkStartSec: startSec - 10,
      chunkEndSec: startSec + 50,
      startSec,
      endSec: startSec + 30,
      confidence: options.confidence ?? 0.5 - index * 0.01,
    });
  });
}

/* ------------------------------------------------------------- contract */

test("a 7 hour source is four sections and forty-two chunks", () => {
  const layout = buildLayout({ durationSec: 7 * 3_600 });

  assert.equal(layout.sections.length, 4);
  assert.equal(layout.chunks.length, 42);
});

test("the target is clamped into the 3-8 window", () => {
  assert.equal(clampTargetClips(0), MIN_TARGET_CLIPS);
  assert.equal(clampTargetClips(2.9), MIN_TARGET_CLIPS);
  assert.equal(clampTargetClips(5), 5);
  assert.equal(clampTargetClips(8), MAX_TARGET_CLIPS);
  assert.equal(clampTargetClips(50), MAX_TARGET_CLIPS);
  assert.throws(() => clampTargetClips(Number.NaN), RangeError);
});

test("a per-chunk cap above three is a configuration error", () => {
  assert.throws(
    () =>
      selectCandidates(
        spacedDrafts(3),
        context({ maxPerChunk: HARD_MAX_PER_CHUNK + 1 }),
      ),
    RangeError,
  );
});

/* ---------------------------------------------------------- chunk cap */

test("a chunk contributes at most three candidates", () => {
  const drafts = [100, 150, 200, 250, 300].map((startSec, index) =>
    draft({
      id: `c${index}`,
      chunkId: "chunk-0",
      chunkStartSec: 90,
      chunkEndSec: 400,
      startSec,
      endSec: startSec + 30,
      confidence: 0.9 - index * 0.1,
    }),
  );

  const result = selectCandidates(drafts, context({ targetClips: 5 }));

  assert.equal(result.selected.length, 3);
  assert.deepEqual(
    result.selected.map((item) => item.id),
    ["c0", "c1", "c2"],
  );
  assert.deepEqual(result.capped.sort(), ["c3", "c4"]);
  assert.equal(result.rejected.length, 0);
});

/* -------------------------------------------------------------- dedupe */

test("overlap above fifty percent merges into the higher score", () => {
  const a = draft({
    id: "a",
    chunkId: "chunk-0",
    chunkStartSec: 90,
    chunkEndSec: 210,
    startSec: 100,
    endSec: 140,
    confidence: 0.9,
  });
  const b = draft({
    id: "b",
    chunkId: "chunk-1",
    chunkStartSec: 100,
    chunkEndSec: 230,
    startSec: 110,
    endSec: 150,
    confidence: 0.4,
  });

  const result = selectCandidates([a, b], context({ targetClips: 4 }));

  assert.deepEqual(
    result.selected.map((item) => item.id),
    ["a"],
  );
  assert.equal(result.merged.length, 1);
  assert.deepEqual(result.merged[0], {
    id: "b",
    intoId: "a",
    overlap: 0.75,
    // The reason is part of the audit trail: an operator can tell a time merge
    // from a seam merge when a clip's window looks wider than what was drafted.
    reason: "overlap",
  });
});

/* -------------------------------------------------------------- target */

test("a large target is capped at eight and a small one at three", () => {
  const many = spacedDrafts(10, { confidence: 0.8 });
  const high = selectCandidates(many, context({ targetClips: 50 }));
  assert.equal(high.target, MAX_TARGET_CLIPS);
  assert.equal(high.selected.length, MAX_TARGET_CLIPS);

  const few = spacedDrafts(5, { confidence: 0.8 });
  const low = selectCandidates(few, context({ targetClips: 1 }));
  assert.equal(low.target, MIN_TARGET_CLIPS);
  assert.equal(low.selected.length, MIN_TARGET_CLIPS);
});

/* ----------------------------------------------------------- validation */

test("a candidate below the minimum length never reaches ranking", () => {
  const short = draft({
    id: "short",
    chunkId: "chunk-0",
    chunkStartSec: 90,
    chunkEndSec: 210,
    startSec: 100,
    endSec: 105,
    confidence: 0.99,
  });
  const valid = draft({
    id: "valid",
    chunkId: "chunk-1",
    chunkStartSec: 290,
    chunkEndSec: 410,
    startSec: 300,
    endSec: 330,
    confidence: 0.2,
  });

  const result = selectCandidates([short, valid], context({ targetClips: 5 }));

  assert.deepEqual(
    result.selected.map((item) => item.id),
    ["valid"],
  );
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0]?.id, "short");
  assert.equal(result.rejected[0]?.issues[0]?.code, "too-short");
});

test("a candidate outside its chunk is refused even if it is valid globally", () => {
  const outside = draft({
    id: "outside",
    chunkId: "chunk-0",
    chunkStartSec: 90,
    chunkEndSec: 210,
    startSec: 1_400,
    endSec: 1_440,
    confidence: 0.9,
  });

  const result = selectCandidates([outside], context());

  assert.equal(result.selected.length, 0);
  assert.equal(result.rejected[0]?.id, "outside");
  assert.match(result.rejected[0]?.issues[0]?.message ?? "", /outside chunk/);
});

test("boundaries snap to word edges before scoring", () => {
  const candidate = draft({
    id: "snap",
    chunkId: "chunk-0",
    chunkStartSec: 90,
    chunkEndSec: 210,
    startSec: 100.4,
    endSec: 130.4,
  });

  const result = selectCandidates(
    [candidate],
    context({
      words: [
        { start: 100, end: 100.5, word: "start" },
        { start: 130, end: 130.5, word: "finish" },
      ],
    }),
  );

  assert.equal(result.selected[0]?.startSec, 100);
  assert.equal(result.selected[0]?.endSec, 130.5);
  assert.equal(result.selected[0]?.durationSec, 30.5);
});

/* ----------------------------------------------------------- determinism */

test("the same drafts in a different order produce the same selection", () => {
  const drafts = spacedDrafts(12, { confidence: 0.7 });
  const forward = selectCandidates(drafts, context({ targetClips: 8 }));
  const backward = selectCandidates(
    [...drafts].reverse(),
    context({ targetClips: 8 }),
  );

  const shape = (result: typeof forward) =>
    result.selected.map((item) => ({
      id: item.id,
      rank: item.rank,
      score: Number(item.score.toFixed(6)),
      startSec: item.startSec,
    }));

  assert.deepEqual(shape(forward), shape(backward));
  assert.equal(forward.selected.length, 8);
});

/* ------------------------------------------------------------- diversity */

test("selection spreads out before relaxing the minimum gap", () => {
  const clump = [100, 110, 120].map((startSec, index) =>
    draft({
      id: `clump-${index}`,
      chunkId: "chunk-0",
      chunkStartSec: 90,
      chunkEndSec: 210,
      startSec,
      endSec: startSec + 20,
      confidence: 0.9,
    }),
  );
  const spread = [200, 300, 400, 500].map((startSec, index) =>
    draft({
      id: `spread-${index}`,
      chunkId: `chunk-${index + 1}`,
      chunkStartSec: startSec - 10,
      chunkEndSec: startSec + 50,
      startSec,
      endSec: startSec + 30,
      confidence: 0.5,
    }),
  );

  const result = selectCandidates(
    [...clump, ...spread],
    context({ targetClips: 6 }),
  );

  assert.equal(result.selected.length, 6);
  const fromClump = result.selected.filter((item) => item.startSec < 200);
  assert.ok(
    fromClump.length <= 2,
    `expected the gap to spread selection, got ${fromClump.map((item) => item.id).join(", ")}`,
  );
});

test("a matching brief breaks a tie without changing the evidence", () => {
  const pricing = draft({
    id: "pricing",
    chunkId: "chunk-0",
    chunkStartSec: 190,
    chunkEndSec: 310,
    startSec: 200,
    endSec: 230,
    confidence: 0.5,
    title: "Pricing strategy that worked",
  });
  const cooking = draft({
    id: "cooking",
    chunkId: "chunk-1",
    chunkStartSec: 390,
    chunkEndSec: 510,
    startSec: 400,
    endSec: 430,
    confidence: 0.5,
    title: "Cooking dinner",
  });

  const result = selectCandidates(
    [cooking, pricing],
    context({ targetClips: 5, brief: "pricing strategy" }),
  );

  assert.equal(result.selected[0]?.id, "pricing");
  assert.equal(result.selected[0]?.rank, 1);
  assert.ok((result.selected[0]?.signals.briefMatch ?? 0) > 0);
});

/* ---------------------------------------------------------------- edges */

test("no drafts is an empty selection, not a failure", () => {
  const result = selectCandidates([], context());
  assert.deepEqual(result.selected, []);
  assert.deepEqual(result.rejected, []);
  assert.deepEqual(result.merged, []);
  assert.equal(result.target, 5);
});
