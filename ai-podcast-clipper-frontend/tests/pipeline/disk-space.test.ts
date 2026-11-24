import test from "node:test";
import assert from "node:assert/strict";

import {
  DiskMeasurementError,
  driveNameFor,
  measureFreeBytes,
  parsePowerShellFreeBytes,
} from "../../src/lib/pipeline/disk-space.ts";

test("a plain byte count parses", () => {
  assert.equal(parsePowerShellFreeBytes("13257646080"), 13_257_646_080);
  assert.equal(parsePowerShellFreeBytes("  13257646080\r\n"), 13_257_646_080);
});

test("zero free is a valid reading, not a parse failure", () => {
  assert.equal(parsePowerShellFreeBytes("0"), 0);
});

test("garbage is rejected instead of coerced", () => {
  assert.throws(() => parsePowerShellFreeBytes(""), /expected a byte count/);
  assert.throws(() => parsePowerShellFreeBytes("1.5"), /expected a byte count/);
  assert.throws(() => parsePowerShellFreeBytes("12 MB"), /expected a byte count/);
});

test("a value beyond safe integers is rejected", () => {
  assert.throws(
    () => parsePowerShellFreeBytes("99999999999999999999"),
    /safe integer/,
  );
});

test("a local drive maps to its provider name", () => {
  assert.equal(driveNameFor("C:\\Users\\example"), "C");
  assert.equal(driveNameFor("D:\\"), "D");
});

test("a UNC path is not a drive letter", () => {
  assert.throws(
    () => driveNameFor("\\\\server\\share\\folder"),
    DiskMeasurementError,
  );
});

test("the current volume is measured now", () => {
  const reading = measureFreeBytes(process.cwd());
  assert.ok(Number.isSafeInteger(reading.bytes));
  assert.ok(reading.bytes >= 0);
  assert.equal(
    reading.source,
    process.platform === "win32" ? "powershell" : "statfs",
  );
});

test("each call is a fresh reading, never a cached value", () => {
  const first = measureFreeBytes(process.cwd());
  const second = measureFreeBytes(process.cwd());

  // Distinct objects, both valid: a module-level cache would return one shared
  // reading and let a stale number outlive the disk state it described.
  assert.notEqual(first, second);
  assert.ok(Number.isSafeInteger(first.bytes) && first.bytes >= 0);
  assert.ok(Number.isSafeInteger(second.bytes) && second.bytes >= 0);
});

test(
  "Windows never trusts statfs",
  { skip: process.platform !== "win32" },
  () => {
    // statfsSync reports 0 free on Windows while the volume clearly has space.
    // The reading must come from PowerShell and must be positive here.
    const reading = measureFreeBytes(process.cwd(), "win32");
    assert.equal(reading.source, "powershell");
    assert.ok(reading.bytes > 0);
  },
);
