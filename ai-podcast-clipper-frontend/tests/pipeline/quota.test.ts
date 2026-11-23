import test from "node:test";
import assert from "node:assert/strict";

import {
  assertAllowedTier,
  decideAfterFailure,
  emptyLedger,
  evaluateSpend,
  OPERATOR_TIER,
  recordUsage,
  TierViolationError,
} from "../../src/lib/pipeline/quota.ts";

test("this installation is free-tier only", () => {
  assert.equal(OPERATOR_TIER, "free");
});

test("a paid operation is refused by policy", () => {
  assert.throws(() => assertAllowedTier("paid"), TierViolationError);
  assert.doesNotThrow(() => assertAllowedTier("free"));
});

test("spending is allowed while the ledger has room", () => {
  const decision = evaluateSpend({
    ledger: recordUsage(emptyLedger("gemini"), { requests: 5, usdSpent: 0 }),
    limits: { requestsPerPeriod: 50, usdPerPeriod: 0.5 },
    requestedUsd: 0,
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.remainingRequests, 45);
});

test("an exhausted request allowance blocks rather than retries", () => {
  const decision = evaluateSpend({
    ledger: recordUsage(emptyLedger("gemini"), { requests: 50 }),
    limits: { requestsPerPeriod: 50 },
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.blockedBy, "requests");
  assert.match(decision.message ?? "", /paused/);
});

test("the daily dollar budget blocks a call that would exceed it", () => {
  const decision = evaluateSpend({
    ledger: recordUsage(emptyLedger("modal"), { usdSpent: 0.48 }),
    limits: { usdPerPeriod: 0.5 },
    requestedUsd: 0.05,
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.blockedBy, "period-budget");
});

test("the per-source budget blocks independently of the daily one", () => {
  const decision = evaluateSpend({
    ledger: emptyLedger("modal"),
    limits: { usdPerPeriod: 5, usdPerSource: 0.1 },
    requestedUsd: 0.08,
    sourceSpentUsd: 0.05,
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.blockedBy, "source-budget");
});

test("usage accumulates and ignores negative deltas", () => {
  const ledger = recordUsage(emptyLedger("gemini"), {
    requests: 2,
    tokensIn: 1_000,
    tokensOut: 200,
    usdSpent: 0.01,
  });
  const next = recordUsage(ledger, {
    requests: 1,
    tokensIn: -50,
    usdSpent: 0.002,
  });

  assert.equal(next.requests, 3);
  assert.equal(next.tokensIn, 1_000);
  assert.equal(next.tokensOut, 200);
  assert.ok(Math.abs(next.usdSpent - 0.012) < 1e-9);
});

test("a quota failure pauses and never falls back", () => {
  const action = decideAfterFailure({
    provider: "gemini",
    attempt: 1,
    maxAttempts: 3,
    quotaBlocked: true,
  });
  assert.equal(action.action, "pause");
  if (action.action === "pause") {
    assert.match(action.reason, /free-tier quota/);
    assert.match(action.reason, /no paid fallback/);
  }
});

test("a transient failure retries with a growing delay", () => {
  const first = decideAfterFailure({
    provider: "gemini",
    attempt: 1,
    maxAttempts: 3,
    quotaBlocked: false,
  });
  assert.equal(first.action, "retry");
  if (first.action === "retry") assert.equal(first.delayMs, 30_000);
});

test("exhausted attempts pause instead of looping forever", () => {
  const action = decideAfterFailure({
    provider: "modal",
    attempt: 3,
    maxAttempts: 3,
    quotaBlocked: false,
  });
  assert.equal(action.action, "pause");
  if (action.action === "pause") {
    assert.match(action.reason, /completed work is kept/);
  }
});
