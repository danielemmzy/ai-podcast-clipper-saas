import test from "node:test";
import assert from "node:assert/strict";

import {
  planCandidateWrites,
  rewrittenChunkIds,
  toCandidateWrite,
} from "../../src/lib/pipeline/candidates.ts";
import type { SelectedCandidate } from "../../src/lib/pipeline/selection.ts";

function selected(
  id: string,
  rank: number,
  overrides: Partial<SelectedCandidate> = {},
): SelectedCandidate {
  const startSec = overrides.startSec ?? 100 + rank * 100;
  const endSec = overrides.endSec ?? startSec + 30;
  return {
    id,
    chunkId: overrides.chunkId ?? `chunk-${rank}`,
    startSec,
    endSec,
    durationSec: endSec - startSec,
    score: overrides.score ?? 0.9 - rank * 0.05,
    rank,
    signals: {
      transcript: 0.6,
      audio: 0.5,
      visual: 0.4,
      chat: 0.3,
      modelConfidence: 0.8,
      briefMatch: 0.1,
    },
    draft: {
      startSec,
      endSec,
      hook: `Hook ${id}`,
      title: `Title ${id}`,
      description: `Description ${id}`,
      category: "story",
      signals: {
        transcript: 0.6,
        audio: 0.5,
        visual: 0.4,
        chat: 0.3,
        modelConfidence: 0.8,
      },
      confidence: 0.8,
      evidence: { transcript: `Evidence ${id}` },
    },
  };
}

/* ------------------------------------------------------------------- rows */

test("a selected candidate becomes one ranked row with its full scores", () => {
  const row = toCandidateWrite(selected("a", 1));

  assert.equal(row.chunkId, "chunk-1");
  assert.equal(row.rank, 1);
  assert.equal(row.hook, "Hook a");
  assert.equal(row.scores.total, row.score);
  assert.equal(row.scores.briefMatch, 0.1);
  assert.deepEqual(row.evidence, { transcript: "Evidence a" });
});

test("an empty hook or an inverted window is refused before the database", () => {
  const emptyHook = selected("a", 1);
  emptyHook.draft = { ...emptyHook.draft, hook: "  " };
  assert.throws(() => toCandidateWrite(emptyHook), RangeError);

  assert.throws(
    () => toCandidateWrite(selected("b", 1, { startSec: 200, endSec: 190 })),
    RangeError,
  );
});

/* -------------------------------------------------------------------- cap */

test("rows keep rank order and truncate at the source cap", () => {
  const selection = {
    selected: [
      selected("third", 3),
      selected("first", 1),
      selected("second", 2),
    ],
  };

  const plan = planCandidateWrites(selection, {
    existingOutsideChunks: 38,
    max: 40,
  });

  assert.deepEqual(
    plan.accepted.map((row) => row.rank),
    [1, 2],
  );
  assert.deepEqual(
    plan.accepted.map((row) => row.title),
    ["Title first", "Title second"],
  );
  assert.deepEqual(
    plan.dropped.map((row) => row.title),
    ["Title third"],
  );
  assert.equal(plan.remaining, 0);
});

test("an exhausted source accepts nothing and drops everything", () => {
  const plan = planCandidateWrites(
    { selected: [selected("a", 1), selected("b", 2)] },
    { existingOutsideChunks: 40, max: 40 },
  );

  assert.deepEqual(plan.accepted, []);
  assert.equal(plan.dropped.length, 2);
  assert.equal(plan.remaining, 0);
});

test("the cap cannot be raised by a caller or set below one", () => {
  assert.throws(
    () =>
      planCandidateWrites(
        { selected: [] },
        { existingOutsideChunks: 0, max: 41 },
      ),
    RangeError,
  );
  assert.throws(
    () =>
      planCandidateWrites(
        { selected: [] },
        { existingOutsideChunks: 0, max: 0 },
      ),
    RangeError,
  );
  assert.throws(
    () => planCandidateWrites({ selected: [] }, { existingOutsideChunks: -1 }),
    RangeError,
  );
});

test("a retry counts only candidates outside the chunks being rewritten", () => {
  const selection = { selected: [selected("a", 1), selected("b", 2)] };

  const fresh = planCandidateWrites(selection, { existingOutsideChunks: 0 });
  const retry = planCandidateWrites(selection, { existingOutsideChunks: 0 });

  assert.deepEqual(fresh, retry);
  assert.equal(fresh.accepted.length, 2);
});

/* --------------------------------------------------------------- chunk ids */

test("rewritten chunk ids are unique and sorted", () => {
  assert.deepEqual(
    rewrittenChunkIds({
      selected: [
        selected("a", 1, { chunkId: "chunk-b" }),
        selected("b", 2, { chunkId: "chunk-a" }),
        selected("c", 3, { chunkId: "chunk-b" }),
      ],
    }),
    ["chunk-a", "chunk-b"],
  );
});
