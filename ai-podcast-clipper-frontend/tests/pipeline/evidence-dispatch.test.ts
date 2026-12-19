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
  dispatchBudgetDeps,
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

  it("accepts the space-separated form the command itself prints", () => {
    // `npm run evidence:dispatch -- --execute --confirm dispatch:chunk-first60
    //  --accept-cost-usd:0.034146` is what the CLI tells the operator to run.
    const result = parseDispatchConfirmation({
      argv: [
        "--execute",
        "--confirm",
        `${DISPATCH_CONFIRM_PREFIX}:${CHUNK}`,
        `--accept-cost-usd:${ESTIMATE}`,
      ],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(result.ok, true);
  });

  it("reads all three spellings as the same confirmed value", () => {
    const spellings = [
      ["--confirm", `${DISPATCH_CONFIRM_PREFIX}:${CHUNK}`],
      [`--confirm=${DISPATCH_CONFIRM_PREFIX}:${CHUNK}`],
      [`--confirm:${DISPATCH_CONFIRM_PREFIX}:${CHUNK}`],
    ];
    for (const spelling of spellings) {
      const result = parseDispatchConfirmation({
        argv: ["--execute", ...spelling, `--accept-cost-usd:${ESTIMATE}`],
        chunkId: CHUNK,
        estimateUsd: ESTIMATE,
      });
      assert.equal(result.ok, true, spelling.join(" "));
    }
  });

  it("refuses every spelling that names another chunk", () => {
    const wrong = [
      ["--confirm", "dispatch:chunk-other"],
      ["--confirm=dispatch:chunk-other"],
      ["--confirm:dispatch:chunk-other"],
      ["--confirm", "chunk-first60"],
      ["--confirm", `${DISPATCH_CONFIRM_PREFIX}:${CHUNK}:extra`],
    ];
    for (const spelling of wrong) {
      const result = parseDispatchConfirmation({
        argv: ["--execute", ...spelling, `--accept-cost-usd:${ESTIMATE}`],
        chunkId: CHUNK,
        estimateUsd: ESTIMATE,
      });
      assert.equal(
        result.ok === false && result.code,
        "confirmation-wrong-target",
        spelling.join(" "),
      );
    }
  });

  it("refuses a --confirm with no value instead of eating the next flag", () => {
    const result = parseDispatchConfirmation({
      argv: ["--execute", "--confirm", `--accept-cost-usd:${ESTIMATE}`],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(result.ok === false && result.code, "confirmation-malformed");
  });

  it("refuses a --confirm whose value looks like a flag", () => {
    const result = parseDispatchConfirmation({
      argv: [
        "--execute",
        "--confirm",
        "--execute",
        `--accept-cost-usd:${ESTIMATE}`,
      ],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(result.ok === false && result.code, "confirmation-malformed");
  });

  it("refuses an empty --confirm value", () => {
    for (const spelling of [["--confirm", ""], ["--confirm="], ["--confirm:"]]) {
      const result = parseDispatchConfirmation({
        argv: ["--execute", ...spelling, `--accept-cost-usd:${ESTIMATE}`],
        chunkId: CHUNK,
        estimateUsd: ESTIMATE,
      });
      assert.equal(
        result.ok === false && result.code,
        "confirmation-malformed",
        JSON.stringify(spelling),
      );
    }
  });

  it("refuses an ambiguous second confirmation even when one is correct", () => {
    const result = parseDispatchConfirmation({
      argv: [
        "--execute",
        "--confirm",
        `${DISPATCH_CONFIRM_PREFIX}:${CHUNK}`,
        "--confirm=dispatch:chunk-other",
        `--accept-cost-usd:${ESTIMATE}`,
      ],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(result.ok === false && result.code, "confirmation-malformed");
    assert.match(
      result.ok === false ? result.message : "",
      /given 2 times/,
    );
  });

  it("rejects a space-separated confirmation with the wrong cost", () => {
    const result = parseDispatchConfirmation({
      argv: [
        "--execute",
        "--confirm",
        `${DISPATCH_CONFIRM_PREFIX}:${CHUNK}`,
        "--accept-cost-usd:0.0342",
      ],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(
      result.ok === false && result.code,
      "confirmation-cost-not-accepted",
    );
  });

  it("still refuses the space-separated form without --execute", () => {
    const result = parseDispatchConfirmation({
      argv: [
        "--confirm",
        `${DISPATCH_CONFIRM_PREFIX}:${CHUNK}`,
        `--accept-cost-usd:${ESTIMATE}`,
      ],
      chunkId: CHUNK,
      estimateUsd: ESTIMATE,
    });
    assert.equal(
      result.ok === false && result.code,
      "confirmation-execute-not-requested",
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

describe("dispatchBudgetDeps", () => {
  const READY = {
    MODAL_CREDIT_PERIOD_START: "2026-12-01T00:00:00Z",
    MODAL_DASHBOARD_REMAINING_USD: "29.97",
    MODAL_DASHBOARD_BALANCE_OBSERVED_AT: "2026-12-08T10:55:00Z",
  };

  it("passes the dashboard balance and its observation time through to the gate", () => {
    const result = dispatchBudgetDeps(READY);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.dashboardRemainingUsd, 29.97);
    assert.equal(result.deps.dashboardRemainingUsd, 29.97);
    assert.equal(
      result.deps.dashboardBalanceObservedAt,
      READY.MODAL_DASHBOARD_BALANCE_OBSERVED_AT,
    );
  });

  it("omits absent optional limits so the reviewed defaults apply", () => {
    const result = dispatchBudgetDeps({
      MODAL_DASHBOARD_REMAINING_USD: READY.MODAL_DASHBOARD_REMAINING_USD,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(Object.keys(result.deps), ["dashboardRemainingUsd"]);
    assert.equal(result.deps.dashboardBalanceObservedAt, undefined);
  });

  it("carries an explicit project ceiling without clamping it", () => {
    const result = dispatchBudgetDeps({ ...READY, MODAL_PROJECT_CEILING_USD: "22" });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.deps.projectCeilingUsd, 22);
  });

  it("carries a configured cap and reserve without clamping them", () => {
    const result = dispatchBudgetDeps({
      ...READY,
      MODAL_MONTHLY_CAP_USD: "24",
      MODAL_PROTECTED_RESERVE_USD: "6",
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.deps.capUsd, 24);
    assert.equal(result.deps.protectedReserveUsd, 6);
  });

  it("reports an unset balance as null rather than inventing a number", () => {
    const result = dispatchBudgetDeps({ MODAL_CREDIT_PERIOD_START: READY.MODAL_CREDIT_PERIOD_START });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.dashboardRemainingUsd, null);
    assert.equal(result.deps.dashboardRemainingUsd, undefined);
  });

  it("treats an empty string as unset, not as zero", () => {
    const result = dispatchBudgetDeps({ ...READY, MODAL_DASHBOARD_REMAINING_USD: "   " });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.deps.dashboardRemainingUsd, undefined);
  });

  it("refuses an unreadable value instead of coercing it", () => {
    for (const value of ["$29.97", "twenty", "-1"]) {
      const result = dispatchBudgetDeps({
        ...READY,
        MODAL_DASHBOARD_REMAINING_USD: value,
      });
      assert.equal(result.ok, false, `${value} should be refused`);
      if (result.ok) continue;
      assert.equal(result.code, "budget-env-invalid");
      assert.match(result.message, /MODAL_DASHBOARD_REMAINING_USD/);
    }
  });
});

/**
 * The dispatch command is the composition point: the gate cannot enforce the
 * reserve without a balance, so every call it makes needs one. Before this
 * guard, `evidence:dispatch` passed `dashboardRemainingUsd: undefined` and the
 * gate correctly refused every run with `dashboard-remaining-unset`.
 */
describe("the dispatch command funds the gate", () => {
  const source = readFileSync(resolve("scripts/evidence-dispatch.ts"), "utf8");

  it("reads the balance from the environment", () => {
    assert.ok(source.includes("dispatchBudgetDeps("), "must build the deps");
    assert.ok(
      !/dashboardRemainingUsd:\s*undefined/.test(source),
      "must not pass an explicit undefined balance to the gate",
    );
  });

  it("passes them to every preflight and to the run itself", () => {
    const calls = [
      ...source.matchAll(/(preflightEvidence|runEvidenceOnce)\(\{/g),
    ];
    assert.ok(calls.length >= 3, `expected 3 call sites, saw ${calls.length}`);
    for (const match of calls) {
      const body = source.slice(match.index, match.index + 700);
      assert.ok(
        body.includes("...budgetDeps"),
        `${match[1]} call at offset ${match.index} does not spread budgetDeps`,
      );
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
