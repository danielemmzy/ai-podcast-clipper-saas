import test from "node:test";
import assert from "node:assert/strict";

import {
  B2_FREE_ALLOWANCE_BYTES,
  planStorageBudget,
  summarizePrunable,
} from "../../src/lib/pipeline/storage-budget.ts";

const GB = 1_000_000_000;

test("plenty of headroom reports ok", () => {
  const budget = planStorageBudget({ usedBytes: 1 * GB });

  assert.equal(budget.ok, true);
  assert.equal(budget.level, "ok");
  assert.equal(budget.allowanceBytes, B2_FREE_ALLOWANCE_BYTES);
  assert.equal(budget.headroomBytes, 9 * GB);
  assert.match(budget.message, /10%/);
});

test("an incoming upload that would exceed the allowance is refused", () => {
  const budget = planStorageBudget({
    usedBytes: 9.5 * GB,
    incomingBytes: 1 * GB,
  });

  assert.equal(budget.ok, false);
  assert.equal(budget.level, "full");
  assert.equal(budget.afterBytes, 10.5 * GB);
  assert.equal(budget.headroomBytes, -0.5 * GB);
  assert.match(budget.message, /over/);
  assert.match(budget.message, /Nothing was uploaded/);
});

test("the warning starts at 90% of the allowance", () => {
  const at = planStorageBudget({ usedBytes: 9 * GB });
  const below = planStorageBudget({ usedBytes: 8.9 * GB });

  assert.equal(at.level, "warn");
  assert.equal(at.ok, true);
  assert.equal(below.level, "ok");
});

test("incoming bytes count toward the warning, not just the refusal", () => {
  const budget = planStorageBudget({
    usedBytes: 8.9 * GB,
    incomingBytes: 0.2 * GB,
  });

  assert.equal(budget.ok, true);
  assert.equal(budget.level, "warn");
});

test("the allowance can be overridden for a test or a different plan", () => {
  const budget = planStorageBudget({
    usedBytes: 400,
    incomingBytes: 200,
    allowanceBytes: 500,
  });

  assert.equal(budget.ok, false);
  assert.equal(budget.level, "full");
});

test("invalid byte counts are refused", () => {
  assert.throws(() => planStorageBudget({ usedBytes: -1 }), RangeError);
  assert.throws(
    () => planStorageBudget({ usedBytes: 1, incomingBytes: Number.NaN }),
    RangeError,
  );
  assert.throws(
    () => planStorageBudget({ usedBytes: 1, allowanceBytes: 0 }),
    RangeError,
  );
});

test("prunable artefacts are grouped by kind, largest first", () => {
  const groups = summarizePrunable([
    { kind: "source-original", bytes: 100 },
    { kind: "chunk-audio", bytes: 300 },
    { kind: "chunk-audio", bytes: 50 },
    { kind: "clip", bytes: 999 },
    { kind: "transcript", bytes: 999 },
  ]);

  assert.deepEqual(groups, [
    { kind: "chunk-audio", bytes: 350, count: 2 },
    { kind: "source-original", bytes: 100, count: 1 },
  ]);
});

test("nothing prunable is an empty list, not a fake entry", () => {
  assert.deepEqual(summarizePrunable([]), []);
});
