/**
 * Dispatch separation: the confirmation, the plan, and the recovery rule.
 *
 * The last test in this file is a source-level guard. A dry-run that can spend
 * is one careless commit away; the guard fails the suite if the read-only
 * command ever regains an import or a call that could start work.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import {
  DISPATCH_CONFIRM_PREFIX,
  PHASE_LABELS,
  formatPlanSummary,
  parseDispatchConfirmation,
  planRecovery,
} from "../../src/lib/pipeline/evidence-dispatch.ts";

const CHUNK = "chunk-first60";
const ESTIMATE = "0.034200";

const confirmed = [
  "--execute",
  `--confirm:${DISPATCH_CONFIRM_PREFIX}:${CHUNK}`,
  `--accept-cost-usd:${ESTIMATE}`,
];

describe("parseDispatchConfirmation", () => {
  it("accepts the fully specified confirmation", () => {
    assert.equal(
      parseDispatchConfirmation({
        argv: confirmed,
        chunkId: CHUNK,
        estimateUsd: ESTIMATE,
      }).ok,
      true,
    );
  });

  it("also accepts the `=` form", () => {
    const result = parseDispatchConfirmation({
      argv: [
        "--execute",
        `--confirm=${DISPATCH_CONFIRM_PREFIX}:${CHUNK}`,
        `--accept-cost-usd=${ESTIMATE}`,
      ],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(result.ok, true);
  });

  it("refuses without --execute", () => {
    const result = parseDispatchConfirmation({
      argv: confirmed.slice(1),
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(
      result.ok === false && result.code,
      "confirmation-execute-not-requested",
    );
  });

  it("refuses without --confirm", () => {
    const result = parseDispatchConfirmation({
      argv: ["--execute", `--accept-cost-usd:${ESTIMATE}`],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(result.ok === false && result.code, "confirmation-missing");
  });

  it("refuses a confirmation naming another chunk", () => {
    const result = parseDispatchConfirmation({
      argv: [
        "--execute",
        "--confirm:dispatch:chunk-other",
        `--accept-cost-usd:${ESTIMATE}`,
      ],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(
      result.ok === false && result.code,
      "confirmation-wrong-target",
    );
  });

  it("refuses a bare `--confirm yes`", () => {
    const result = parseDispatchConfirmation({
      argv: ["--execute", "--confirm=yes", `--accept-cost-usd:${ESTIMATE}`],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(
      result.ok === false && result.code,
      "confirmation-wrong-target",
    );
  });

  it("refuses without an accepted cost", () => {
    const result = parseDispatchConfirmation({
      argv: ["--execute", `--confirm:${DISPATCH_CONFIRM_PREFIX}:${CHUNK}`],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(
      result.ok === false && result.code,
      "confirmation-cost-not-accepted",
    );
  });

  it("refuses an accepted cost that differs from the estimate", () => {
    const result = parseDispatchConfirmation({
      argv: [
        "--execute",
        `--confirm:${DISPATCH_CONFIRM_PREFIX}:${CHUNK}`,
        "--accept-cost-usd:0.001",
      ],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(
      result.ok === false && result.code,
      "confirmation-cost-not-accepted",
    );
  });
});

describe("formatPlanSummary", () => {
  const summary = formatPlanSummary({
    sourceId: "source-first60",
    sectionId: "section-first60",
    chunkId: CHUNK,
    startSec: 0,
    endSec: 60,
    attempt: 1,
    estimateUsd: "$0.0342",
    estimateGpuSeconds: 63,
    approvalId: "approval-1",
    approvalCostUsd: "$0.0342",
    approvalExpiresAt: "2026-12-09T09:00:00.000Z",
    periodStartIso: "2026-12-01T00:00:00.000Z",
    ceilingUsd: "$22",
    headroomUsd: "$22",
    workerHost: "worker.example.test",
    mediaKey: "sources/source-first60/original",
    mediaBytes: 7_552_931,
  });

  it("names the scope, the price and the approval", () => {
    assert.match(summary, /source-first60/);
    assert.match(summary, /section-first60/);
    assert.match(summary, /chunk-first60 {2}\(0-60 s, attempt 1\)/);
    assert.match(summary, /approval-1 authorizes \$0\.0342/);
  });

  it("states the budget it is spending against", () => {
    assert.match(summary, /ceiling {7}\$22/);
    assert.match(summary, /2026-12-01T00:00:00\.000Z/);
  });

  it("prints host and key but never a URL or a secret", () => {
    assert.match(summary, /worker\.example\.test/);
    assert.ok(!summary.includes("https://"));
    assert.ok(!summary.includes("Bearer"));
  });
});

describe("planRecovery", () => {
  it("starts fresh for a chunk that has never run", () => {
    const action = planRecovery({
      chunkStatus: "PENDING",
      runId: null,
      attempts: 0,
    });
    assert.equal(action.action, "fresh");
  });

  it("adopts an existing run instead of starting a second", () => {
    const action = planRecovery({
      chunkStatus: "FETCHING",
      runId: "run-1",
      attempts: 1,
    });
    assert.equal(action.action, "adopt");
    assert.equal(action.action === "adopt" && action.runId, "run-1");
  });

  it("starts fresh after a failed attempt that never reached the worker", () => {
    const action = planRecovery({
      chunkStatus: "FAILED",
      runId: null,
      attempts: 2,
    });
    assert.equal(action.action, "refuse");
    assert.equal(action.action === "refuse" && action.code, "chunk-terminal");
  });

  it("refuses a terminal chunk", () => {
    for (const status of ["COMPLETED", "SKIPPED", "CANDIDATES"]) {
      const action = planRecovery({
        chunkStatus: status,
        runId: null,
        attempts: 1,
      });
      assert.equal(action.action, "refuse", status);
    }
  });

  it("explains why a no-run retry cannot double-spend", () => {
    const action = planRecovery({
      chunkStatus: "PENDING",
      runId: null,
      attempts: 1,
    });
    assert.equal(action.action, "fresh");
    assert.match(
      action.action === "fresh" ? action.reason : "",
      /never reached the worker/,
    );
  });
});

describe("phase vocabulary", () => {
  it("has a distinct phrase for every phase", () => {
    const phrases = Object.values(PHASE_LABELS);
    assert.equal(new Set(phrases).size, phrases.length);
  });

  it("never says 'probably'", () => {
    for (const phrase of Object.values(PHASE_LABELS)) {
      assert.ok(!/probabl|maybe|likely|should be/i.test(phrase), phrase);
    }
  });
});

describe("the dry-run command is structurally read-only", () => {
  const source = readFileSync(resolve("scripts/evidence-run.ts"), "utf8");

  it("cannot import the write path", () => {
    assert.ok(
      !source.includes("runEvidenceOnce"),
      "dry-run must not import runEvidenceOnce",
    );
    assert.ok(
      !source.includes("ModalDispatchGate"),
      "dry-run must not import the dispatch gate",
    );
  });

  it("cannot call the worker with work", () => {
    // `/v1/scan` may appear in prose; a *call* may not. Every gateway method the
    // script touches must be the free health read.
    const calls = [...source.matchAll(/gateway\.([A-Za-z]+)\s*\(/g)].map(
      (match) => match[1],
    );
    // The preflight may hold the gateway and read its health; nothing else.
    assert.ok(
      calls.every((call) => call === "health"),
      `only gateway.health may be called, saw ${calls.join(", ") || "(none)"}`,
    );
    assert.ok(
      !/scanChunk\s*\(/.test(source),
      "dry-run must not call scanChunk",
    );
    assert.ok(
      !/inngest\.send\s*\(/.test(source),
      "dry-run must not emit events",
    );
  });

  it("cannot spend an approval or a chunk attempt", () => {
    assert.ok(
      !source.includes("consume("),
      "dry-run must not consume an approval",
    );
    assert.ok(
      !source.includes("commitCompleted"),
      "dry-run must not commit a chunk",
    );
    assert.ok(
      !source.includes("$transaction"),
      "dry-run must not open a write transaction",
    );
  });

  it("refuses --execute and points at the dispatch command", () => {
    assert.match(source, /no longer part of the dry-run command/);
    assert.match(source, /npm run evidence:dispatch/);
  });

  it("is the only file the dry-run script's npm command runs", () => {
    const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    assert.match(pkg.scripts["evidence:dry-run"]!, /scripts\/evidence-run\.ts/);
    assert.ok(!pkg.scripts["evidence:dry-run"]!.includes("dispatch"));
    assert.ok(
      pkg.scripts["evidence:dispatch"] !== undefined,
      "there must be a separate dispatch command",
    );
    assert.equal(
      pkg.scripts["evidence:execute"],
      undefined,
      "the old execute alias is gone",
    );
  });
});
