import test from "node:test";
import assert from "node:assert/strict";

import {
  createModalDispatchGate,
} from "../../src/server/modal-gate.ts";
import type {
  ConfirmationLookup,
  ConfirmationStore,
  DashboardConfirmation,
  ModalLedgerStore,
} from "../../src/server/modal-gate.ts";
import { EVIDENCE_OPERATION } from "../../src/lib/pipeline/modal-ledger.ts";

const NOW = Date.UTC(2026, 1, 15, 12, 0, 0); // 2026-02-15T12:00:00Z
const ANCHOR = "2026-01-10T00:00:00.000Z";
const FEBRUARY_10 = Date.UTC(2026, 1, 10);

interface Recorded {
  periodStart: Date;
  gpuSeconds: number;
  usdSpent: number;
  idempotencyKey?: string;
}

class FakeLedger implements ModalLedgerStore {
  monthToDate = 0;
  reserved = 0;
  recorded: Recorded[] = [];
  reservations: number[] = [];
  releases: number[] = [];
  reads = 0;
  failOnRead = false;

  async monthToDateUsd(_periodStart: Date): Promise<number> {
    this.reads += 1;
    if (this.failOnRead) throw new Error("ledger should not have been read");
    return this.monthToDate;
  }

  async reservedUsd(_periodStart: Date): Promise<number> {
    this.reads += 1;
    if (this.failOnRead) throw new Error("ledger should not have been read");
    return this.reserved;
  }

  async reserve(input: { periodStart: Date; usd: number }): Promise<void> {
    this.reserved += input.usd;
    this.reservations.push(input.usd);
  }

  async release(input: { periodStart: Date; usd: number }): Promise<void> {
    this.reserved = Math.max(0, this.reserved - input.usd);
    this.releases.push(input.usd);
  }

  async record(input: Recorded): Promise<void | { duplicate?: boolean }> {
    this.recorded.push(input);
  }
}

interface Row {
  id: string;
  sourceId: string;
  sectionId: string | null;
  operation: string;
  estimatedCostUsd: number;
  estimatedRuntimeSec: number;
  consumedAt: number | null;
}

class FakeConfirmations implements ConfirmationStore {
  rows: Row[] = [];
  /** When set, every read returns the same row even after it was consumed. */
  frozen: DashboardConfirmation | null = null;
  lookups: ConfirmationLookup[] = [];

  async findUnconsumed(
    input: ConfirmationLookup,
  ): Promise<DashboardConfirmation | null> {
    this.lookups.push(input);
    if (this.frozen !== null) return this.frozen;

    const row = this.rows.find(
      (candidate) =>
        candidate.sourceId === input.sourceId &&
        candidate.sectionId === input.sectionId &&
        candidate.consumedAt === null &&
        (input.operation === undefined ||
          candidate.operation === input.operation) &&
        (input.excludeOperation === undefined ||
          candidate.operation !== input.excludeOperation),
    );
    if (row === undefined) return null;
    return {
      id: row.id,
      estimatedCostUsd: row.estimatedCostUsd,
      estimatedRuntimeSec: row.estimatedRuntimeSec,
    };
  }

  async consume(id: string, now: number): Promise<boolean> {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (row === undefined || row.consumedAt !== null) return false;
    row.consumedAt = now;
    return true;
  }

  add(overrides: Partial<Row> = {}): Row {
    const row: Row = {
      id: `approval-${this.rows.length + 1}`,
      sourceId: "source-1",
      sectionId: null,
      operation: "modal-section-scan",
      estimatedCostUsd: 1,
      estimatedRuntimeSec: 3_600,
      consumedAt: null,
      ...overrides,
    };
    this.rows.push(row);
    return row;
  }
}

function serialLock(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

function setup(
  options: {
    anchor?: string | null;
    capUsd?: number;
    dashboardRemainingUsd?: number;
    dashboardBalanceObservedAt?: string | null;
    protectedReserveUsd?: number;
    projectCeilingUsd?: number;
  } = {},
) {
  const ledger = new FakeLedger();
  const confirmations = new FakeConfirmations();
  const gate = createModalDispatchGate({
    ledger,
    confirmations,
    anchor: options.anchor === undefined ? ANCHOR : options.anchor,
    ...(options.capUsd === undefined ? {} : { capUsd: options.capUsd }),
    dashboardRemainingUsd:
      options.dashboardRemainingUsd === undefined
        ? 1000
        : options.dashboardRemainingUsd,
    dashboardBalanceObservedAt:
      options.dashboardBalanceObservedAt === undefined
        ? new Date(NOW - 60_000).toISOString()
        : options.dashboardBalanceObservedAt,
    ...(options.protectedReserveUsd === undefined
      ? {}
      : { protectedReserveUsd: options.protectedReserveUsd }),
    ...(options.projectCeilingUsd === undefined
      ? {}
      : { projectCeilingUsd: options.projectCeilingUsd }),
    withLock: serialLock(),
    now: () => NOW,
  });
  return { ledger, confirmations, gate };
}

const AUTHORIZE = {
  sourceId: "source-1",
  estimateUsd: 0.2,
  gpuSeconds: 369,
};

/* ------------------------------------------------------------------- tests */

test("a confirmed dispatch under the cap is authorized and consumed", async () => {
  const { ledger, confirmations, gate } = setup();
  ledger.monthToDate = 1;
  const row = confirmations.add();

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.approvalId, row.id);
    assert.equal(result.periodStart, FEBRUARY_10);
    assert.equal(result.effectiveCeilingUsd, 22);
    assert.equal(result.remainingUsd, 21);
  }
  assert.equal(row.consumedAt, NOW);
});

test("an approval is one-shot: the next dispatch needs a new one", async () => {
  const { confirmations, gate } = setup();
  confirmations.add();

  const first = await gate.authorize(AUTHORIZE);
  const second = await gate.authorize(AUTHORIZE);

  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.reason, "no-dashboard-confirmation");
});

test("two dispatches racing for one approval produce exactly one winner", async () => {
  const { confirmations, gate } = setup();
  const row = confirmations.add();
  // Both calls observe the same unconsumed row; only the CAS can decide.
  confirmations.frozen = {
    id: row.id,
    estimatedCostUsd: row.estimatedCostUsd,
    estimatedRuntimeSec: row.estimatedRuntimeSec,
  };

  const results = await Promise.all([
    gate.authorize(AUTHORIZE),
    gate.authorize(AUTHORIZE),
  ]);

  assert.equal(results.filter((result) => result.ok).length, 1);
  const refused = results.find((result) => !result.ok);
  assert.ok(refused !== undefined);
  if (refused !== undefined && !refused.ok) {
    assert.match(refused.message, /already used/);
  }
});

test("no confirmation means the ledger is consulted but nothing is spent", async () => {
  const { ledger, gate } = setup();
  ledger.monthToDate = 3;

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "no-dashboard-confirmation");
  assert.equal(ledger.recorded.length, 0);
});

test("a dispatch over the cap is refused and the approval is not burned", async () => {
  const { ledger, confirmations, gate } = setup();
  ledger.monthToDate = 23.9;
  const row = confirmations.add();

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "cap-exceeded");
  assert.equal(row.consumedAt, null, "a refusal must not spend the confirmation");
  assert.equal(ledger.recorded.length, 0);
});

test("an approval for less than the estimate does not authorise the dispatch", async () => {
  const { confirmations, gate } = setup();
  const row = confirmations.add({ estimatedCostUsd: 0.1 });

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "approval-does-not-cover-estimate");
  assert.equal(row.consumedAt, null);
});

test("a missing anchor pauses before the ledger or an approval is touched", async () => {
  const { ledger, confirmations, gate } = setup({ anchor: null });
  ledger.failOnRead = true;
  const row = confirmations.add();

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "anchor-unset");
  assert.equal(ledger.reads, 0);
  assert.equal(row.consumedAt, null);
});

test("an approval above $24 at construction is a loud error", () => {
  const ledger = new FakeLedger();
  const confirmations = new FakeConfirmations();

  assert.throws(
    () =>
      createModalDispatchGate({
        ledger,
        confirmations,
        capUsd: 25,
        anchor: ANCHOR,
      }),
    RangeError,
  );
});

test("a lower cap is honoured", async () => {
  const { ledger, confirmations, gate } = setup({ capUsd: 0.25 });
  ledger.monthToDate = 0.1;
  confirmations.add({ estimatedCostUsd: 1 });
  confirmations.add({ estimatedCostUsd: 1 });

  const allowed = await gate.authorize({ ...AUTHORIZE, estimateUsd: 0.15 });
  assert.equal(allowed.ok, true);

  const refused = await gate.authorize({ ...AUTHORIZE, estimateUsd: 0.2 });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.reason, "cap-exceeded");
});

test("recordMeasured writes the measured cost into the authorized period", async () => {
  const { ledger, gate } = setup();

  const result = await gate.recordMeasured({
    periodStart: FEBRUARY_10,
    gpuSeconds: 300,
  });

  assert.deepEqual(result, { usdSpent: 0.1626 });
  assert.equal(ledger.recorded.length, 1);
  assert.equal(ledger.recorded[0]!.periodStart.getTime(), FEBRUARY_10);
  assert.equal(ledger.recorded[0]!.gpuSeconds, 300);
  assert.equal(ledger.recorded[0]!.usdSpent, 0.1626);
});

test("recordMeasured can price a T4 dispatch", async () => {
  const { ledger, gate } = setup();

  const result = await gate.recordMeasured({
    periodStart: FEBRUARY_10,
    gpuSeconds: 300,
    gpu: "T4",
  });

  assert.deepEqual(result, { usdSpent: 0.0492 });
  assert.equal(ledger.recorded[0]!.usdSpent, 0.0492);
});

test("the section is part of the confirmation lookup", async () => {
  const { confirmations, gate } = setup();
  confirmations.add({ sectionId: null });

  const result = await gate.authorize({ ...AUTHORIZE, sectionId: "section-9" });

  assert.equal(result.ok, false);
  assert.deepEqual(confirmations.lookups, [
    {
      sourceId: "source-1",
      sectionId: "section-9",
      excludeOperation: EVIDENCE_OPERATION,
    },
  ]);
});

test("normal dispatch never spends a one-time evidence approval", async () => {
  const { confirmations, gate } = setup();
  confirmations.add({ operation: EVIDENCE_OPERATION });

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "no-dashboard-confirmation");
  assert.equal(confirmations.rows[0]!.consumedAt, null);
});

test("the evidence path matches its operation exactly and spends that row", async () => {
  const { confirmations, gate } = setup();
  const row = confirmations.add({ operation: EVIDENCE_OPERATION });

  const result = await gate.authorize({
    ...AUTHORIZE,
    operation: EVIDENCE_OPERATION,
  });

  assert.equal(result.ok, true);
  assert.equal(row.consumedAt, NOW);
  assert.deepEqual(confirmations.lookups, [
    {
      sourceId: "source-1",
      sectionId: null,
      operation: EVIDENCE_OPERATION,
    },
  ]);
});

test("the evidence path cannot spend a normal approval", async () => {
  const { confirmations, gate } = setup();
  confirmations.add({ operation: "modal-section-scan" });

  const result = await gate.authorize({
    ...AUTHORIZE,
    operation: EVIDENCE_OPERATION,
  });

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "no-dashboard-confirmation");
  assert.equal(confirmations.rows[0]!.consumedAt, null);
});

test("a missing ledger table is a refusal, not an exception", async () => {
  const ledger = new FakeLedger();
  ledger.monthToDateUsd = async () => {
    const error = new Error("The table `public.QuotaLedger` does not exist");
    (error as { code?: string }).code = "P2021";
    throw error;
  };
  const confirmations = new FakeConfirmations();
  confirmations.add();
  const gate = createModalDispatchGate({
    ledger,
    confirmations,
    anchor: ANCHOR,
    now: () => NOW,
  });

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, "store-unavailable");
    assert.match(result.message, /QuotaLedger/);
  }
  assert.equal(confirmations.rows[0]!.consumedAt, null);
});

test("a missing approval table is a refusal and does not dispatch", async () => {
  const ledger = new FakeLedger();
  const confirmations = new FakeConfirmations();
  confirmations.findUnconsumed = async () => {
    const error = new Error("The table `public.Approval` does not exist");
    (error as { code?: string }).code = "P2021";
    throw error;
  };
  const gate = createModalDispatchGate({
    ledger,
    confirmations,
    anchor: ANCHOR,
    now: () => NOW,
  });

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "store-unavailable");
});

test("a corrupt ledger value is refused, not treated as zero", async () => {
  const { ledger, confirmations, gate } = setup();
  ledger.monthToDate = Number.NaN;
  confirmations.add();

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "ledger-invalid");
  assert.equal(confirmations.rows[0]!.consumedAt, null);
});

test("a corrupt approval estimate is refused, not treated as covering", async () => {
  const { confirmations, gate } = setup();
  const row = confirmations.add({ estimatedCostUsd: Number.NaN });

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, "approval-does-not-cover-estimate");
  }
  assert.equal(row.consumedAt, null);
});

/* --------------------------------------------------------------- reserve */

test("a gate without the dashboard balance refuses instead of assuming the cap", async () => {
  const ledger = new FakeLedger();
  const confirmations = new FakeConfirmations();
  const row = confirmations.add({ estimatedCostUsd: 100 });
  const gate = createModalDispatchGate({
    ledger,
    confirmations,
    anchor: ANCHOR,
    withLock: serialLock(),
    now: () => NOW,
  });

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "dashboard-remaining-unset");
  assert.equal(row.consumedAt, null);
  assert.equal(ledger.reserved, 0);
});

test("the confirmed O-01 figures allow $22 and refuse $22.01", async () => {
  const allowedSetup = setup({ dashboardRemainingUsd: 28 });
  allowedSetup.confirmations.add({ estimatedCostUsd: 100 });
  const allowed = await allowedSetup.gate.authorize({
    ...AUTHORIZE,
    estimateUsd: 22,
  });
  assert.equal(allowed.ok, true);
  if (allowed.ok) {
    assert.equal(allowed.remainingUsd, 22);
    assert.equal(allowed.effectiveCeilingUsd, 22);
    assert.equal(allowed.protectedReserveUsd, 6);
    assert.equal(allowed.reservedUsd, 22);
  }
  assert.equal(allowedSetup.ledger.reserved, 22);

  const refusedSetup = setup({ dashboardRemainingUsd: 28 });
  const refusedRow = refusedSetup.confirmations.add({ estimatedCostUsd: 100 });
  const refused = await refusedSetup.gate.authorize({
    ...AUTHORIZE,
    estimateUsd: 22.01,
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.reason, "reserve-protected");
  assert.equal(refusedRow.consumedAt, null);
  assert.equal(refusedSetup.ledger.reserved, 0);
});

test("a reserve below $6 is a loud construction error", () => {
  const ledger = new FakeLedger();
  const confirmations = new FakeConfirmations();

  assert.throws(
    () =>
      createModalDispatchGate({
        ledger,
        confirmations,
        protectedReserveUsd: 5,
        anchor: ANCHOR,
      }),
    RangeError,
  );
});

test("raising the reserve lowers the effective ceiling", async () => {
  const setup10 = setup({
    dashboardRemainingUsd: 28,
    protectedReserveUsd: 10,
  });
  setup10.confirmations.add({ estimatedCostUsd: 100 });
  const allowed = await setup10.gate.authorize({
    ...AUTHORIZE,
    estimateUsd: 18,
  });
  assert.equal(allowed.ok, true);
  if (allowed.ok) {
    assert.equal(allowed.effectiveCeilingUsd, 18);
    assert.equal(allowed.protectedReserveUsd, 10);
  }

  const refusedSetup = setup({
    dashboardRemainingUsd: 28,
    protectedReserveUsd: 10,
  });
  refusedSetup.confirmations.add({ estimatedCostUsd: 100 });
  const refused = await refusedSetup.gate.authorize({
    ...AUTHORIZE,
    estimateUsd: 18.01,
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.reason, "reserve-protected");
});

test("concurrent dispatches cannot both reserve the same headroom", async () => {
  const { ledger, confirmations, gate } = setup({ dashboardRemainingUsd: 28 });
  confirmations.add({ estimatedCostUsd: 100 });
  confirmations.add({ estimatedCostUsd: 100 });

  const results = await Promise.all([
    gate.authorize({ ...AUTHORIZE, estimateUsd: 22 }),
    gate.authorize({ ...AUTHORIZE, estimateUsd: 22 }),
  ]);

  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(ledger.reserved, 22);
  assert.equal(
    confirmations.rows.filter((row) => row.consumedAt !== null).length,
    1,
  );
});

test("a lock failure is a refusal, not a thrown error, and consumes nothing", async () => {
  const ledger = new FakeLedger();
  const confirmations = new FakeConfirmations();
  const row = confirmations.add({ estimatedCostUsd: 100 });
  const gate = createModalDispatchGate({
    ledger,
    confirmations,
    anchor: ANCHOR,
    dashboardRemainingUsd: 28,
    withLock: async () => {
      throw new Error("advisory lock timeout");
    },
    now: () => NOW,
  });

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "store-unavailable");
  assert.equal(row.consumedAt, null);
  assert.equal(ledger.reserved, 0);
});

test("recordMeasured releases the reservation only after the spend is recorded", async () => {
  const { ledger, gate } = setup({ dashboardRemainingUsd: 28 });

  const result = await gate.recordMeasured({
    periodStart: FEBRUARY_10,
    gpuSeconds: 300,
    reservedUsd: 0.5,
  });

  assert.deepEqual(result, { usdSpent: 0.1626 });
  assert.equal(ledger.recorded.length, 1);
  assert.deepEqual(ledger.releases, [0.5]);
});

test("recordMeasured forwards the run key and skips release on a duplicate replay", async () => {
  const { ledger, gate } = setup({ dashboardRemainingUsd: 28 });
  const keys: Array<string | undefined> = [];
  ledger.recorded = [];
  ledger.record = async (input) => {
    keys.push(input.idempotencyKey);
    return { duplicate: true };
  };

  const result = await gate.recordMeasured({
    periodStart: FEBRUARY_10,
    gpuSeconds: 300,
    reservedUsd: 0.5,
    idempotencyKey: "modal-measured:run-1",
  });

  assert.deepEqual(result, { usdSpent: 0.1626, duplicate: true });
  assert.deepEqual(keys, ["modal-measured:run-1"]);
  assert.deepEqual(ledger.releases, [], "a replay must not release another hold");
});

/* -------------------------------------------------- balance freshness/ceiling */

test("a stale balance blocks dispatch before the ledger or approval is touched", async () => {
  const { ledger, confirmations, gate } = setup({
    dashboardRemainingUsd: 28,
    dashboardBalanceObservedAt: new Date(NOW - 31 * 60_000).toISOString(),
  });
  const row = confirmations.add({ estimatedCostUsd: 100 });

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "dashboard-balance-stale");
  assert.equal(ledger.reads, 0);
  assert.equal(row.consumedAt, null);
  assert.equal(ledger.reserved, 0);
});

test("a missing balance observation time blocks dispatch", async () => {
  const { ledger, confirmations, gate } = setup({
    dashboardRemainingUsd: 28,
    dashboardBalanceObservedAt: null,
  });
  const row = confirmations.add({ estimatedCostUsd: 100 });

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "dashboard-balance-unobserved");
  assert.equal(ledger.reads, 0);
  assert.equal(row.consumedAt, null);
  assert.equal(ledger.reserved, 0);
});

test("an unparseable balance observation time blocks dispatch", async () => {
  const { confirmations, gate } = setup({
    dashboardRemainingUsd: 28,
    dashboardBalanceObservedAt: "yesterday",
  });
  confirmations.add({ estimatedCostUsd: 100 });

  const result = await gate.authorize(AUTHORIZE);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "dashboard-balance-unobserved");
});

test("the $22 project ceiling is enforced even with a larger dashboard balance", async () => {
  const allowedSetup = setup({ dashboardRemainingUsd: 29.98 });
  allowedSetup.confirmations.add({ estimatedCostUsd: 100 });
  const allowed = await allowedSetup.gate.authorize({
    ...AUTHORIZE,
    estimateUsd: 22,
  });
  assert.equal(allowed.ok, true);
  if (allowed.ok) {
    assert.equal(allowed.remainingUsd, 22);
    assert.equal(allowed.effectiveCeilingUsd, 22);
  }

  const refusedSetup = setup({ dashboardRemainingUsd: 29.98 });
  const row = refusedSetup.confirmations.add({ estimatedCostUsd: 100 });
  const refused = await refusedSetup.gate.authorize({
    ...AUTHORIZE,
    estimateUsd: 22.01,
  });
  assert.equal(refused.ok, false);
  assert.equal(row.consumedAt, null);
  assert.equal(refusedSetup.ledger.reserved, 0);
});

test("a project ceiling above $22 is a loud construction error", () => {
  const ledger = new FakeLedger();
  const confirmations = new FakeConfirmations();

  assert.throws(
    () =>
      createModalDispatchGate({
        ledger,
        confirmations,
        projectCeilingUsd: 23,
        anchor: ANCHOR,
        now: () => NOW,
      }),
    RangeError,
  );
});
