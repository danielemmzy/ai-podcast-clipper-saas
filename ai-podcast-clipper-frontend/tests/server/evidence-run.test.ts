import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import { preflightEvidence } from "../../src/server/evidence-run.ts";
import type { WorkerGateway } from "../../src/server/gateway.ts";
import type { EvidenceManifest } from "../../src/lib/pipeline/evidence-run.ts";
import { EVIDENCE_OPERATION } from "../../src/lib/pipeline/modal-ledger.ts";
import type { Health } from "../../src/lib/contracts.ts";

const MANIFEST: EvidenceManifest = {
  version: 1,
  operation: EVIDENCE_OPERATION,
  approvalId: "approval-first60",
  sourceId: "source-first60",
  ownerUserId: "user-1",
  sectionId: "section-first60",
  chunkId: "chunk-first60",
  startSec: 0,
  endSec: 60,
  attempt: 1,
  asr: "modal",
  durationSec: 60,
  expected: { minWordCount: 1, maxGpuSeconds: 120 },
};

const HEALTH: Health = {
  ffmpeg: true,
  ffprobe: true,
  ytdlp: false,
  fonts: false,
  diskFreeMb: 500_000,
  asrLocal: false,
  asrRemote: false,
  buildId: "build-1",
  modelId: "large-v2",
  volumeWarm: false,
  ready: false,
  pipeline: { media: false, asr: false, observations: false, upload: false },
  pipelineSource: "measured",
};

interface ApprovalCall {
  where: Record<string, unknown>;
}

class FakeDb {
  failWith: unknown = null;
  approvalCalls: ApprovalCall[] = [];
  writes = 0;

  quotaRows: Record<string, { usdSpent: unknown } | null> = {};

  quotaLedger = {
    findUnique: async (call: {
      where: { provider_periodStart: { provider: string } };
    }) => {
      if (this.failWith !== null) throw this.failWith;
      return this.quotaRows[call.where.provider_periodStart.provider] ?? null;
    },
    upsert: async () => ({}),
    updateMany: async () => ({ count: 0 }),
  };

  source = {
    findUnique: async () => {
      if (this.failWith !== null) throw this.failWith;
      return {
        id: "source-first60",
        userId: "user-1",
        kind: "UPLOAD",
        storageMode: "PERSISTED_UPLOAD",
        status: "READY",
        durationSec: 100,
      };
    },
  };

  section = {
    findUnique: async () => {
      if (this.failWith !== null) throw this.failWith;
      return {
        id: "section-first60",
        sourceId: "source-first60",
        index: 0,
        startSec: 0,
        endSec: 60,
      };
    },
  };

  chunk = {
    findUnique: async () => {
      if (this.failWith !== null) throw this.failWith;
      return {
        id: "chunk-first60",
        sourceId: "source-first60",
        sectionId: "section-first60",
        index: 0,
        startSec: 0,
        endSec: 60,
        status: "PENDING",
        attempts: 0,
      };
    },
  };

  approval = {
    findFirst: async (call: ApprovalCall) => {
      this.approvalCalls.push(call);
      if (this.failWith !== null) throw this.failWith;
      return this.approvalRow;
    },
    updateMany: async () => {
      this.writes += 1;
      return { count: 1 };
    },
  };

  approvalRow: {
    id: string;
    estimatedCostUsd: unknown;
    estimatedRuntimeSec: number;
  } | null = {
    id: "approval-first60",
    estimatedCostUsd: { toNumber: () => 0.0342 },
    estimatedRuntimeSec: 63,
  };

  auditEvent = {
    create: async () => {
      this.writes += 1;
      return {};
    },
  };
}

function fakeGateway(health: Health = HEALTH): WorkerGateway {
  return {
    health: async () => health,
  } as unknown as WorkerGateway;
}

function setup() {
  const db = new FakeDb();
  return {
    db,
    deps: {
      db: db as unknown as PrismaClient,
      gateway: fakeGateway(),
      manifest: MANIFEST,
      anchor: "2026-01-10T00:00:00.000Z",
      dashboardRemainingUsd: 28,
      now: () => Date.UTC(2026, 1, 15, 12, 0, 0),
    },
  };
}

test("a fully prepared fixture passes preflight without writing anything", async () => {
  const { db, deps } = setup();

  const result = await preflightEvidence(deps);

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.chunk.attempts, 0);
    assert.ok(Math.abs(result.estimate.usd - 0.034146) < 1e-12);
    assert.equal(result.approval.id, "approval-first60");
  }
  assert.equal(db.writes, 0, "preflight must not consume or write");
});

test("preflight pins the evidence operation and the exact approval id", async () => {
  const { db, deps } = setup();

  await preflightEvidence(deps);

  const where = db.approvalCalls[0]!.where;
  assert.equal(where.operation, EVIDENCE_OPERATION);
  assert.equal(where.id, "approval-first60");
  assert.equal(where.sourceId, "source-first60");
  assert.equal(where.sectionId, "section-first60");
  assert.equal(where.consumedAt, null);
});

test("a missing pipeline table is a database refusal, not a crash", async () => {
  const { db, deps } = setup();
  const error = new Error("The table `public.Source` does not exist");
  (error as { code?: string }).code = "P2021";
  db.failWith = error;

  const result = await preflightEvidence(deps);

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.result.code, "database-unavailable");
    assert.match(result.result.message, /Phase 0 migration/);
  }
});

test("a missing approval is an approval refusal, not a dispatch", async () => {
  const { db, deps } = setup();
  db.approvalRow = null;

  const result = await preflightEvidence(deps);

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.result.code, "approval-unavailable");
    assert.match(result.result.message, /no unconsumed approval/);
  }
  assert.equal(db.writes, 0);
});

test("a chunk that is no longer PENDING is refused before the workflow", async () => {
  const { db, deps } = setup();
  db.chunk = {
    findUnique: async () => ({
      id: "chunk-first60",
      sourceId: "source-first60",
      sectionId: "section-first60",
      index: 0,
      startSec: 0,
      endSec: 60,
      status: "TRANSCRIBING",
      attempts: 1,
    }),
  };

  const result = await preflightEvidence(deps);

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.result.code, "scope-mismatch");
    assert.match(result.result.message, /PENDING/);
  }
});

test("an unhealthy worker is refused before the claim", async () => {
  const db = new FakeDb();
  const result = await preflightEvidence({
    db: db as unknown as PrismaClient,
    gateway: fakeGateway({ ...HEALTH, ffmpeg: false, ready: false }),
    manifest: MANIFEST,
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.result.code, "worker-not-ready");
    assert.match(result.result.message, /ffmpeg/);
  }
  assert.equal(db.writes, 0);
});

/* ------------------------------------------------------------ media access */

test("media is proven to exist before the worker is asked", async () => {
  const { db, deps } = setup();
  const seen: string[] = [];
  const healthCalls: string[] = [];

  const result = await preflightEvidence({
    ...deps,
    gateway: {
      health: async () => {
        healthCalls.push("health");
        return HEALTH;
      },
    } as unknown as WorkerGateway,
    media: {
      async head(key) {
        seen.push(key);
        return { exists: true, sizeBytes: 7_552_931 };
      },
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(seen, ["sources/source-first60/original"]);
  assert.equal(healthCalls.length, 1);
  assert.equal(db.writes, 0);
});

test("a missing media object refuses before the approval is touched", async () => {
  const { db, deps } = setup();
  const healthCalls: string[] = [];

  const result = await preflightEvidence({
    ...deps,
    gateway: {
      health: async () => {
        healthCalls.push("health");
        return HEALTH;
      },
    } as unknown as WorkerGateway,
    media: { head: async () => ({ exists: false }) },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.result.code, "storage-unavailable");
    assert.match(result.result.message, /does not exist/);
  }
  assert.equal(healthCalls.length, 0, "storage is checked before the worker");
  assert.equal(
    db.approvalCalls.length,
    0,
    "no approval lookup after a storage refusal",
  );
  assert.equal(db.writes, 0);
});

test("an empty media object is refused", async () => {
  const { deps } = setup();
  const result = await preflightEvidence({
    ...deps,
    media: { head: async () => ({ exists: true, sizeBytes: 0 }) },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.result.code, "storage-unavailable");
    assert.match(result.result.message, /empty/);
  }
});

test("unreadable storage is a typed refusal, not a crash", async () => {
  const { deps } = setup();
  const result = await preflightEvidence({
    ...deps,
    media: {
      head: async () => {
        throw new Error("Access Denied");
      },
    },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.result.code, "storage-unavailable");
    assert.match(result.result.message, /could not be read/);
  }
});

test("a URL source is not probed in the bucket", async () => {
  const db = new FakeDb();
  (db as unknown as { source: Record<string, unknown> }).source = {
    id: "source-first60",
    userId: "user-1",
    kind: "YOUTUBE",
    storageMode: "EPHEMERAL_URL",
    status: "READY",
    durationSec: 3_600,
  };
  let probed = 0;

  const result = await preflightEvidence({
    db: db as unknown as PrismaClient,
    gateway: fakeGateway(),
    media: {
      async head() {
        probed += 1;
        return { exists: false };
      },
    },
    manifest: { ...MANIFEST, endSec: 60 },
  });

  // Whatever the later verdict, the probe must not run for an ephemeral source.
  assert.equal(probed, 0);
  assert.ok(result.ok === false || result.ok === true);
});

/**
 * The balance is not optional for the gate.
 *
 * `evaluateModalDispatch` refuses `dashboard-remaining-unset` without a finite
 * balance, because the protected reserve has nothing to protect without it.
 * That is the correct behaviour; the bug it exposed lived in the caller that
 * never supplied the value. These two tests pin the boundary from the side the
 * gate owns, so a future "fix" cannot silence it by making the balance optional.
 */
test("preflight refuses a dispatch with no dashboard balance", async () => {
  const { db, deps } = setup();
  const withoutBalance = { ...deps };
  delete (withoutBalance as { dashboardRemainingUsd?: number })
    .dashboardRemainingUsd;

  const result = await preflightEvidence(withoutBalance);

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.result.code, "budget-refused");
    assert.match(result.result.message, /dashboard-remaining-unset/);
    assert.match(result.result.message, /balance is not set/);
  }
  assert.equal(db.writes, 0, "a budget refusal must not write");
});

test("the same preflight passes once the balance is supplied", async () => {
  const { deps } = setup();
  const result = await preflightEvidence({ ...deps, dashboardRemainingUsd: 29.97 });

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.budget.dashboardRemainingUsd, 29.97);
    // Preflight bounds by cap and reserve only ($29.97 - $6 = $23.97). The $22
    // project ceiling is applied by the dispatch gate inside runEvidenceOnce,
    // so the gate is strictly the stricter of the two.
    assert.equal(result.budget.effectiveCeilingUsd, 23.97);
  }
});
