import test from "node:test";
import assert from "node:assert/strict";

import {
  dedupeCandidates,
  overlapRatio,
} from "../../src/lib/pipeline/dedupe.ts";

test("overlap uses the shorter span, so containment scores 1.0", () => {
  assert.equal(
    overlapRatio({ startSec: 0, endSec: 45 }, { startSec: 10, endSec: 15 }),
    1,
  );
});

test("overlap of two equal spans is the intersection fraction", () => {
  const ratio = overlapRatio(
    { startSec: 0, endSec: 60 },
    { startSec: 30, endSec: 90 },
  );
  assert.ok(Math.abs(ratio - 0.5) < 1e-9);
});

test("zero-length spans never divide by zero", () => {
  assert.equal(
    overlapRatio({ startSec: 5, endSec: 5 }, { startSec: 0, endSec: 10 }),
    0,
  );
});

test("exactly 50 percent overlap does not merge", () => {
  const result = dedupeCandidates([
    { id: "a", startSec: 0, endSec: 60, score: 0.9 },
    { id: "b", startSec: 30, endSec: 120, score: 0.5 },
  ]);
  assert.equal(result.kept.length, 2);
  assert.equal(result.merged.length, 0);
});

test("just over 50 percent overlap merges into the higher score", () => {
  const result = dedupeCandidates([
    { id: "a", startSec: 0, endSec: 61, score: 0.9 },
    { id: "b", startSec: 30, endSec: 120, score: 0.5 },
  ]);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0]?.id, "a");
  assert.equal(result.merged.length, 1);
  assert.equal(result.merged[0]?.intoId, "a");
  assert.ok((result.merged[0]?.overlap ?? 0) > 0.5);
});

test("the winner is the higher score regardless of input order", () => {
  const input = [
    { id: "weak", startSec: 0, endSec: 60, score: 0.2 },
    { id: "strong", startSec: 5, endSec: 65, score: 0.95 },
  ];
  const forward = dedupeCandidates(input);
  const reversed = dedupeCandidates([...input].reverse());

  assert.deepEqual(
    forward.kept.map((c) => c.id),
    ["strong"],
  );
  assert.deepEqual(
    reversed.kept.map((c) => c.id),
    ["strong"],
  );
});

test("identical spans merge", () => {
  const result = dedupeCandidates([
    { id: "a", startSec: 10, endSec: 40, score: 0.6 },
    { id: "b", startSec: 10, endSec: 40, score: 0.7 },
  ]);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0]?.id, "b");
});

test("survivors are returned in chronological order", () => {
  const result = dedupeCandidates([
    { id: "late", startSec: 500, endSec: 540, score: 0.9 },
    { id: "early", startSec: 10, endSec: 50, score: 0.8 },
  ]);
  assert.deepEqual(
    result.kept.map((c) => c.id),
    ["early", "late"],
  );
});

test("deterministic for identical scores", () => {
  const input = [
    { id: "c", startSec: 10, endSec: 50, score: 0.5 },
    { id: "a", startSec: 10, endSec: 50, score: 0.5 },
    { id: "b", startSec: 200, endSec: 240, score: 0.5 },
  ];
  const first = dedupeCandidates(input);
  const second = dedupeCandidates([...input].reverse());
  assert.deepEqual(
    first.kept.map((c) => c.id),
    second.kept.map((c) => c.id),
  );
});

test("an out-of-range threshold is rejected", () => {
  assert.throws(() => dedupeCandidates([], -0.1), RangeError);
  assert.throws(() => dedupeCandidates([], 1.1), RangeError);
});
