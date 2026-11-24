import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  canRunConcurrently,
  DISK_BUDGET,
  formatBytes,
  hasOperatingReserve,
  isRemoteStage,
  MiB,
  OPERATING_RESERVE,
  preflightDisk,
  REMOTE_STAGES,
  requirementFor,
} from "../../src/lib/pipeline/disk.ts";

/** Free space measured on this machine when Phase 0 was written. */
const MEASURED_FREE_BYTES = Math.round(1.01 * 1024 * MiB);

/** One approved clip: 160 MiB working set + 256 MiB margin. */
const RENDER_REQUIRED = DISK_BUDGET.renderWorkingSet + DISK_BUDGET.safetyMargin;

test("the working-set budget is explicit, not optimistic", () => {
  assert.equal(DISK_BUDGET.chunkWorkingSet, 900 * MiB);
  assert.equal(DISK_BUDGET.renderWorkingSet, 160 * MiB);
  assert.equal(DISK_BUDGET.localAsr, 400 * MiB);
  assert.equal(DISK_BUDGET.installTools, 224 * MiB);
  assert.equal(DISK_BUDGET.safetyMargin, 256 * MiB);
});

test("the operating reserve is 1 GiB and is checked, not assumed", () => {
  assert.equal(OPERATING_RESERVE, 1024 * MiB);
  assert.equal(hasOperatingReserve(OPERATING_RESERVE), true);
  assert.equal(hasOperatingReserve(OPERATING_RESERVE - 1), false);
  assert.equal(hasOperatingReserve(0), false);
  assert.throws(() => hasOperatingReserve(-1), RangeError);
});

test("the FFmpeg install gate reserves the pair plus margin", () => {
  assert.equal(
    requirementFor("installTools").requiredBytes,
    224 * MiB + 256 * MiB,
  );
});

test("requirements include the safety margin", () => {
  assert.equal(
    requirementFor("analysis").requiredBytes,
    DISK_BUDGET.chunkWorkingSet + DISK_BUDGET.safetyMargin,
  );
});

test("analysis is reported on the laptop, never enforced there", () => {
  assert.deepEqual(REMOTE_STAGES, ["analysis"]);
  assert.equal(isRemoteStage("analysis"), true);
  assert.equal(isRemoteStage("render"), false);

  const verdict = preflightDisk({
    stage: "analysis",
    freeBytes: MEASURED_FREE_BYTES,
  });

  assert.equal(verdict.ok, true);
  assert.equal(verdict.gated, false);
  assert.equal(verdict.shortfallBytes, 0);
  assert.match(verdict.message, /remote worker/);
  // The requirement is still computed, for the worker-side check.
  assert.equal(verdict.requiredBytes, 900 * MiB + 256 * MiB);
});

test("an explicit remote reading still enforces the analysis requirement", () => {
  const verdict = preflightDisk({
    stage: "analysis",
    freeBytes: 100 * MiB,
    scope: "remote",
  });

  assert.equal(verdict.gated, true);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.shortfallBytes, 900 * MiB + 256 * MiB - 100 * MiB);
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
    stage: "render",
    freeBytes: 8 * 1024 * MiB,
  });
  assert.equal(verdict.ok, true);
  assert.ok(verdict.headroomBytes > 0);
});

test("the shortfall is reported in bytes so it can be acted on", () => {
  const verdict = preflightDisk({ stage: "render", freeBytes: 0 });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.shortfallBytes, RENDER_REQUIRED);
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

test("exactly at the requirement passes", () => {
  const verdict = preflightDisk({ stage: "render", freeBytes: RENDER_REQUIRED });

  assert.equal(verdict.gated, true);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.headroomBytes, 0);
  assert.equal(verdict.shortfallBytes, 0);
});

test("one byte below the requirement refuses", () => {
  const verdict = preflightDisk({
    stage: "render",
    freeBytes: RENDER_REQUIRED - 1,
  });

  assert.equal(verdict.ok, false);
  assert.equal(verdict.headroomBytes, -1);
  assert.equal(verdict.shortfallBytes, 1);
  assert.match(verdict.message, /Only/);
});

test("the install gate has the same boundary behaviour", () => {
  const required = requirementFor("installTools").requiredBytes;

  assert.equal(
    preflightDisk({ stage: "installTools", freeBytes: required }).ok,
    true,
  );
  assert.equal(
    preflightDisk({ stage: "installTools", freeBytes: required - 1 }).ok,
    false,
  );
});

test("the disk module contains no filesystem cleanup", () => {
  const source = readFileSync(
    new URL("../../src/lib/pipeline/disk.ts", import.meta.url),
    "utf8",
  );

  // This module decides; it never touches the disk, so it cannot delete.
  assert.doesNotMatch(source, /node:fs|require\(["']fs["']\)/);
  assert.doesNotMatch(
    source,
    /\b(rmSync|rmdirSync|unlinkSync|fs\.rm|fs\.unlink|fs\.rmdir)\b/,
  );
});
