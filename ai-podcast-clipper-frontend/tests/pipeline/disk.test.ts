import test from "node:test";
import assert from "node:assert/strict";

import {
  canRunConcurrently,
  DISK_BUDGET,
  formatBytes,
  MiB,
  preflightDisk,
  requirementFor,
} from "../../src/lib/pipeline/disk.ts";

/** Free space measured on this machine when Phase 0 was written. */
const MEASURED_FREE_BYTES = Math.round(1.01 * 1024 * MiB);

test("the working-set budget is explicit, not optimistic", () => {
  assert.equal(DISK_BUDGET.chunkWorkingSet, 900 * MiB);
  assert.equal(DISK_BUDGET.renderWorkingSet, 160 * MiB);
  assert.equal(DISK_BUDGET.safetyMargin, 256 * MiB);
});

test("requirements include the safety margin", () => {
  assert.equal(
    requirementFor("analysis").requiredBytes,
    DISK_BUDGET.chunkWorkingSet + DISK_BUDGET.safetyMargin,
  );
});

test("the measured 1.01 GB free is not enough for analysis", () => {
  const verdict = preflightDisk({
    stage: "analysis",
    freeBytes: MEASURED_FREE_BYTES,
  });

  assert.equal(verdict.ok, false);
  assert.ok(verdict.shortfallBytes > 0);
  assert.match(verdict.message, /Only/);
  assert.match(verdict.message, /another drive|Free /);
});

test("the measured 1.01 GB free is enough to render one clip", () => {
  const verdict = preflightDisk({
    stage: "render",
    freeBytes: MEASURED_FREE_BYTES,
  });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.shortfallBytes, 0);
});

test("a comfortable disk passes with headroom", () => {
  const verdict = preflightDisk({
    stage: "analysis",
    freeBytes: 8 * 1024 * MiB,
  });
  assert.equal(verdict.ok, true);
  assert.ok(verdict.headroomBytes > 0);
});

test("the shortfall is reported in bytes so it can be acted on", () => {
  const verdict = preflightDisk({ stage: "analysis", freeBytes: 0 });
  assert.equal(verdict.ok, false);
  assert.equal(
    verdict.shortfallBytes,
    DISK_BUDGET.chunkWorkingSet + DISK_BUDGET.safetyMargin,
  );
});

test("two concurrent chunks would need two working sets", () => {
  assert.equal(canRunConcurrently(2 * 1024 * MiB, 1), true);
  assert.equal(canRunConcurrently(2 * 1024 * MiB, 2), false);
  assert.throws(() => canRunConcurrently(MiB, 0), RangeError);
});

test("byte formatting is stable across scales", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2 * 1024), "2 KB");
  assert.equal(formatBytes(900 * MiB), "900 MB");
  assert.equal(formatBytes(1.5 * 1024 * MiB), "1.50 GB");
});

test("a negative free-space reading is a bug, not a warning", () => {
  assert.throws(() => preflightDisk({ stage: "analysis", freeBytes: -1 }), RangeError);
});
