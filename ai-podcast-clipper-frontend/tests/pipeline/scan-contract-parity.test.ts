import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  ScanChunkRequestSchema,
  ScanResultSchema,
} from "../../src/lib/contracts.ts";

interface RequestCase {
  name: string;
  idempotencyKey: string;
  valid: boolean;
  payload: unknown;
}

interface ResultCase {
  name: string;
  valid: boolean;
  result: unknown;
}

interface Fixture {
  description: string;
  requests: RequestCase[];
  results: ResultCase[];
}

/**
 * The same JSON is read by `chunk_worker`'s Python suite. A case added here is
 * a case both languages must agree on; editing one side to accept a payload the
 * other refuses is the drift this file exists to catch.
 */
const fixture = JSON.parse(
  readFileSync(
    new URL("../fixtures/scan-contract-cases.json", import.meta.url),
    "utf8",
  ),
) as Fixture;

test("every shared request case parses exactly as both sides expect", () => {
  for (const entry of fixture.requests) {
    assert.equal(
      ScanChunkRequestSchema.safeParse(entry.payload).success,
      entry.valid,
      entry.name,
    );
  }
});

test("every shared result case validates exactly as both sides expect", () => {
  for (const entry of fixture.results) {
    assert.equal(
      ScanResultSchema.safeParse(entry.result).success,
      entry.valid,
      entry.name,
    );
  }
});

test("the fixture covers both accepted and refused cases", () => {
  // A fixture that silently lost its negative cases would pass while testing
  // nothing. Assert the shape so deletion is visible.
  for (const [label, cases] of [
    ["requests", fixture.requests],
    ["results", fixture.results],
  ] as const) {
    assert.ok(cases.some((entry) => entry.valid), `${label}: no valid case`);
    assert.ok(cases.some((entry) => !entry.valid), `${label}: no invalid case`);
  }
});
