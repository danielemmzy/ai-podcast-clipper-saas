/**
 * Real PostgreSQL integration tests.
 *
 * These tests run only when `TEST_DATABASE_URL` points at a disposable
 * database. They exercise the Prisma stores against actual PostgreSQL
 * constraints and transaction behaviour, not a mocked client.
 *
 * Never point `TEST_DATABASE_URL` at production. The schema is expected to
 * have been pushed to the disposable database first (`prisma db push`).
 */

import test from "node:test";
import assert from "node:assert/strict";

import { PrismaClient } from "@prisma/client";

import {
  createPrismaCandidateStore,
} from "../../src/server/candidate-store.ts";
import { createPrismaChunkStore } from "../../src/server/chunk-store.ts";
import {
  MODAL_PROVIDER,
  MODAL_RESERVATION_PROVIDER,
  createPrismaBudgetLock,
  createPrismaConfirmationStore,
  createPrismaModalLedgerStore,
} from "../../src/server/modal-store.ts";
import { createPrismaRenderQueueStore } from "../../src/server/render-queue-store.ts";
import { applyCheckoutCredit } from "../../src/server/stripe-webhook.ts";
import { confirmUpload } from "../../src/server/upload-confirmation.ts";
import {
  beginUpload,
  SIGNED_UPLOAD_EXPIRES_SEC,
} from "../../src/server/upload-begin.ts";
import { sourceOriginalKey } from "../../src/lib/sources/index.ts";
import type { SelectedCandidate } from "../../src/lib/pipeline/selection.ts";
import type { ChunkRecord } from "../../src/lib/pipeline/chunk-state.ts";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip =
  TEST_DATABASE_URL === undefined || TEST_DATABASE_URL.trim() === ""
    ? "TEST_DATABASE_URL is not set"
    : false;

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let sequence = 0;
const unique = (prefix: string): string => `${prefix}-${RUN}-${++sequence}`;

function selected(
  id: string,
  rank: number,
  chunkId: string,
  startSec: number,
): SelectedCandidate {
  return {
    id,
    chunkId,
    startSec,
    endSec: startSec + 30,
    durationSec: 30,
    score: 0.9 - rank * 0.1,
    rank,
    signals: {
      transcript: 0.6,
      audio: 0.5,
      visual: 0.4,
      chat: 0.3,
      modelConfidence: 0.8,
      briefMatch: 0,
    },
    draft: {
      startSec,
      endSec: startSec + 30,
      hook: `Hook ${id}`,
      title: `Title ${id}`,
      description: `Description ${id}`,
      category: "story",
      signals: {
        transcript: 0.6,
        audio: 0.5,
        visual: 0.4,
        chat: 0.3,
        modelConfidence: 0.8,
      },
      confidence: 0.8,
      evidence: { transcript: `Evidence ${id}` },
    },
  };
}

async function seedUser(db: PrismaClient) {
  return db.user.create({
    data: {
      email: `${unique("user")}@example.test`,
      password: "not-a-real-password-hash",
    },
    select: { id: true },
  });
}

interface SeedSourceOptions {
  maxCandidates?: number;
  durationSec?: number;
}

async function seedSource(
  db: PrismaClient,
  userId: string,
  options: SeedSourceOptions = {},
) {
  const source = await db.source.create({
    data: {
      userId,
      kind: "UPLOAD",
      storageMode: "PERSISTED_UPLOAD",
      status: "REVIEW",
      title: unique("source"),
      durationSec: options.durationSec ?? 600,
      maxCandidates: options.maxCandidates ?? 40,
    },
    select: { id: true },
  });
  const section = await db.section.create({
    data: {
      sourceId: source.id,
      index: 0,
      startSec: 0,
      endSec: options.durationSec ?? 600,
    },
    select: { id: true },
  });
  const chunk = await db.chunk.create({
    data: {
      sourceId: source.id,
      sectionId: section.id,
      index: 0,
      startSec: 0,
      endSec: options.durationSec ?? 600,
      status: "COMPLETED",
      attempts: 1,
      audioKey: "audio.wav",
      transcriptKey: "words.json",
      transcriptHash: "hash",
      wordCount: 100,
      verifiedAt: new Date(),
      completedAt: new Date(),
    },
    select: { id: true },
  });
  return { sourceId: source.id, sectionId: section.id, chunkId: chunk.id };
}

async function seedCandidate(
  db: PrismaClient,
  ids: { sourceId: string; chunkId: string },
  overrides: {
    status?: "PROPOSED" | "APPROVED" | "REJECTED" | "RENDERED" | "RENDER_FAILED";
    title?: string;
    startSec?: number;
    endSec?: number;
  } = {},
) {
  return db.candidate.create({
    data: {
      sourceId: ids.sourceId,
      chunkId: ids.chunkId,
      startSec: overrides.startSec ?? 100,
      endSec: overrides.endSec ?? 130,
      hook: "A hook",
      title: overrides.title ?? "Original title",
      description: "Original description",
      category: "story",
      score: 0.8,
      scores: { transcript: 0.6 },
      evidence: { transcript: "evidence" },
      status: overrides.status ?? "PROPOSED",
    },
    select: { id: true },
  });
}

test(
  "real PostgreSQL store behaviour and concurrency",
  { skip },
  async (t) => {
    const db = new PrismaClient({
      datasources: { db: { url: TEST_DATABASE_URL } },
      log: ["error"],
    });
    const userIds: string[] = [];

    t.after(async () => {
      if (userIds.length > 0) {
        await db.user.deleteMany({ where: { id: { in: userIds } } });
      }
      await db.quotaLedger.deleteMany({
        where: {
          provider: { in: [MODAL_PROVIDER, MODAL_RESERVATION_PROVIDER] },
          periodStart: {
            gte: new Date("2042-01-01T00:00:00.000Z"),
            lt: new Date("2043-01-01T00:00:00.000Z"),
          },
        },
      });
      await db.auditEvent.deleteMany({
        where: {
          OR: [
            { actor: "stripe" },
            { id: { startsWith: "modal-measured" } },
          ],
        },
      });
      await db.$disconnect();
    });

    const user = async () => {
      const created = await seedUser(db);
      userIds.push(created.id);
      return created.id;
    };

    await t.test("saveSelection caps rows and preserves approvals on rewrite", async () => {
      const owner = await user();
      const ids = await seedSource(db, owner, { maxCandidates: 2 });
      const store = createPrismaCandidateStore(db);

      // An approved candidate outside the rewritten chunk counts toward the cap
      // and must not be deleted by the rewrite.
      const secondChunk = await db.chunk.create({
        data: {
          sourceId: ids.sourceId,
          sectionId: ids.sectionId,
          index: 1,
          startSec: 600,
          endSec: 1200,
          status: "COMPLETED",
        },
        select: { id: true },
      });
      const approved = await seedCandidate(
        db,
        { sourceId: ids.sourceId, chunkId: secondChunk.id },
        { status: "APPROVED", title: "Keep me" },
      );
      await seedCandidate(db, ids, { status: "PROPOSED", title: "Replace me" });

      const result = await store.saveSelection({
        sourceId: ids.sourceId,
        selection: {
          selected: [
            selected("a", 1, ids.chunkId, 100),
            selected("b", 2, ids.chunkId, 200),
          ],
        },
      });

      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.accepted, 1);
        assert.equal(result.dropped, 1);
      }
      const rows = await db.candidate.findMany({
        where: { sourceId: ids.sourceId },
        select: { title: true, status: true },
      });
      assert.equal(rows.length, 2);
      assert.ok(rows.some((row) => row.title === "Keep me" && row.status === "APPROVED"));
      assert.ok(rows.some((row) => row.title === "Title a" && row.status === "PROPOSED"));
      assert.ok(!rows.some((row) => row.title === "Replace me"));
      const section = await db.section.findUniqueOrThrow({
        where: { id: ids.sectionId },
        select: { candidateCount: true },
      });
      assert.equal(section.candidateCount, 2);
      void approved;
    });

    await t.test("review edit invalidates approval and records feedback", async () => {
      const owner = await user();
      const other = await user();
      const ids = await seedSource(db, owner);
      const candidate = await seedCandidate(db, ids, { status: "APPROVED" });
      const store = createPrismaCandidateStore(db);

      const edited = await store.applyReview({
        userId: owner,
        candidateId: candidate.id,
        action: "edit",
        title: "Corrected title",
      });
      assert.equal(edited.ok, true);
      if (edited.ok) {
        assert.equal(edited.status, "PROPOSED");
        assert.equal(edited.noop, false);
      }

      const row = await db.candidate.findUniqueOrThrow({
        where: { id: candidate.id },
        select: { status: true, title: true, feedback: true },
      });
      assert.equal(row.status, "PROPOSED");
      assert.equal(row.title, "Corrected title");
      assert.equal(row.feedback.length, 1);

      // The same edit again is a no-op and writes no second feedback row.
      const noop = await store.applyReview({
        userId: owner,
        candidateId: candidate.id,
        action: "edit",
        title: "Corrected title",
      });
      assert.equal(noop.ok, true);
      if (noop.ok) assert.equal(noop.noop, true);
      assert.equal(
        await db.feedback.count({ where: { candidateId: candidate.id } }),
        1,
      );

      // Another account cannot see or change the candidate.
      const foreign = await store.applyReview({
        userId: other,
        candidateId: candidate.id,
        action: "approve",
      });
      assert.equal(foreign.ok, false);
      if (!foreign.ok) assert.equal(foreign.code, "CANDIDATE_NOT_FOUND");
    });

    await t.test("approval and rejection are compare-and-swap and survive reloads", async () => {
      const owner = await user();
      const ids = await seedSource(db, owner);
      const candidate = await seedCandidate(db, ids);
      const store = createPrismaCandidateStore(db);

      const approved = await store.applyReview({
        userId: owner,
        candidateId: candidate.id,
        action: "approve",
      });
      assert.equal(approved.ok, true);
      if (approved.ok) assert.equal(approved.status, "APPROVED");

      const rejected = await store.applyReview({
        userId: owner,
        candidateId: candidate.id,
        action: "reject",
        reason: "not the right moment",
      });
      assert.equal(rejected.ok, true);
      if (rejected.ok) assert.equal(rejected.status, "REJECTED");

      const row = await db.candidate.findUniqueOrThrow({
        where: { id: candidate.id },
        select: { status: true, feedback: true },
      });
      assert.equal(row.status, "REJECTED");
      assert.equal(row.feedback.length, 2);
    });

    await t.test("two concurrent render claims have one winner", async () => {
      const owner = await user();
      const ids = await seedSource(db, owner);
      const candidate = await seedCandidate(db, ids, { status: "APPROVED" });
      const store = createPrismaCandidateStore(db);

      const results = await Promise.all([
        store.claimForRender({ userId: owner, candidateId: candidate.id }),
        store.claimForRender({ userId: owner, candidateId: candidate.id }),
        store.claimForRender({ userId: owner, candidateId: candidate.id }),
      ]);

      assert.equal(results.filter((result) => result.ok).length, 1);
      for (const result of results.filter((item) => !item.ok)) {
        assert.equal(result.ok, false);
        if (!result.ok) assert.equal(result.code, "ALREADY_CONSUMED");
      }
      const row = await db.candidate.findUniqueOrThrow({
        where: { id: candidate.id },
        select: { status: true },
      });
      assert.equal(row.status, "RENDERED");
    });

    await t.test("concurrent edit and render claim never mix states", async () => {
      const owner = await user();
      const ids = await seedSource(db, owner);
      const store = createPrismaCandidateStore(db);

      for (let attempt = 0; attempt < 8; attempt += 1) {
        const candidate = await seedCandidate(db, ids, {
          status: "APPROVED",
          title: "Before",
        });
        const [edit, claim] = await Promise.all([
          store.applyReview({
            userId: owner,
            candidateId: candidate.id,
            action: "edit",
            title: "After",
          }),
          store.claimForRender({ userId: owner, candidateId: candidate.id }),
        ]);

        const row = await db.candidate.findUniqueOrThrow({
          where: { id: candidate.id },
          select: { status: true, title: true },
        });
        assert.equal(edit.ok !== claim.ok, true);
        if (claim.ok) {
          // The claim won, so the edit lost without changing the text.
          assert.equal(row.status, "RENDERED");
          assert.equal(row.title, "Before");
        } else {
          // The edit won and invalidated the approval before the claim.
          assert.equal(row.status, "PROPOSED");
          assert.equal(row.title, "After");
        }
      }
    });

    await t.test("concurrent render enqueue creates exactly one job", async () => {
      const owner = await user();
      const ids = await seedSource(db, owner);
      const candidate = await seedCandidate(db, ids, { status: "APPROVED" });
      const store = createPrismaRenderQueueStore(db);

      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          store.enqueueApproved({ candidateId: candidate.id, userId: owner }),
        ),
      );

      assert.equal(results.filter((result) => result.ok).length, 1);
      const jobs = await db.renderJob.findMany({
        where: { candidateId: candidate.id },
      });
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]?.status, "QUEUED");
      const row = await db.candidate.findUniqueOrThrow({
        where: { id: candidate.id },
        select: { status: true },
      });
      assert.equal(row.status, "RENDERED");

      // The losing requests do not create a second job or a second charge.
      const again = await store.enqueueApproved({
        candidateId: candidate.id,
        userId: owner,
      });
      assert.equal(again.ok, false);
      if (!again.ok) assert.equal(again.code, "ALREADY_CONSUMED");
    });

    await t.test("render queue claims, proves completion, fails and recovers", async () => {
      const owner = await user();
      const ids = await seedSource(db, owner);
      const store = createPrismaRenderQueueStore(db);
      const first = await seedCandidate(db, ids, { status: "APPROVED" });

      const queued = await store.enqueueApproved({
        candidateId: first.id,
        userId: owner,
      });
      assert.equal(queued.ok, true);
      if (!queued.ok) return;

      const next = await store.nextJob();
      assert.notEqual(next, null);
      assert.equal(await store.begin(queued.jobId, Date.now()), true);
      assert.equal(await store.begin(queued.jobId, Date.now()), false);

      // A DONE row cannot exist without the measured proof.
      await assert.rejects(() =>
        store.complete(
          queued.jobId,
          {
            outputKey: "",
            durationSec: 0,
            width: 0,
            height: 0,
          } as never,
          Date.now(),
        ),
      );

      const completed = await store.complete(
        queued.jobId,
        {
          outputKey: "clips/out.mp4",
          durationSec: 30,
          width: 1080,
          height: 1920,
        },
        Date.now(),
      );
      assert.equal(completed, true);
      const done = await db.renderJob.findUniqueOrThrow({
        where: { id: queued.jobId },
        select: { status: true, attempts: true },
      });
      assert.equal(done.status, "DONE");
      assert.equal(done.attempts, 1);

      // A failed render moves the candidate to RENDER_FAILED, and a fresh
      // approval is required before it can be queued again.
      const second = await seedCandidate(db, ids, { status: "APPROVED" });
      const queuedSecond = await store.enqueueApproved({
        candidateId: second.id,
        userId: owner,
      });
      assert.equal(queuedSecond.ok, true);
      if (!queuedSecond.ok) return;
      assert.equal(await store.begin(queuedSecond.jobId, Date.now()), true);
      assert.equal(
        await store.fail(queuedSecond.jobId, "encoder exited 1", Date.now()),
        true,
      );
      const failedCandidate = await db.candidate.findUniqueOrThrow({
        where: { id: second.id },
        select: { status: true },
      });
      assert.equal(failedCandidate.status, "RENDER_FAILED");

      // Stale recovery only moves a RENDERING row back to QUEUED once.
      const third = await seedCandidate(db, ids, { status: "APPROVED" });
      const queuedThird = await store.enqueueApproved({
        candidateId: third.id,
        userId: owner,
      });
      assert.equal(queuedThird.ok, true);
      if (!queuedThird.ok) return;
      assert.equal(await store.begin(queuedThird.jobId, Date.now()), true);
      const recovered = await Promise.all([
        store.recoverStale([queuedThird.jobId], Date.now()),
        store.recoverStale([queuedThird.jobId], Date.now()),
      ]);
      assert.equal(recovered.reduce((sum, count) => sum + count, 0), 1);
      const recoveredRow = await db.renderJob.findUniqueOrThrow({
        where: { id: queuedThird.jobId },
        select: { status: true },
      });
      assert.equal(recoveredRow.status, "QUEUED");

      // A session-scoped queue list never shows or recovers another user's job.
      const other = await user();
      const otherIds = await seedSource(db, other);
      const otherCandidate = await seedCandidate(db, otherIds, { status: "APPROVED" });
      const otherQueued = await store.enqueueApproved({
        candidateId: otherCandidate.id,
        userId: other,
      });
      assert.equal(otherQueued.ok, true);
      if (!otherQueued.ok) return;
      const ownerJobs = await store.list(100, owner);
      assert.equal(ownerJobs.some((job) => job.id === otherQueued.jobId), false);
      assert.ok(ownerJobs.every((job) => job.sourceId === ids.sourceId));
      const otherJobs = await store.list(100, other);
      assert.deepEqual(otherJobs.map((job) => job.id), [otherQueued.jobId]);
    });

    await t.test("chunk claim CAS, commit and stale requeue are single-winner", async () => {
      const owner = await user();
      const ids = await seedSource(db, owner);
      const chunk = await db.chunk.create({
        data: {
          sourceId: ids.sourceId,
          sectionId: ids.sectionId,
          index: 1,
          startSec: 600,
          endSec: 1200,
          status: "PENDING",
          attempts: 0,
        },
        select: { id: true },
      });
      const store = createPrismaChunkStore(db);
      const now = Date.now();

      const claims = await Promise.all(
        Array.from({ length: 4 }, () => store.claim(chunk.id, now)),
      );
      assert.equal(claims.filter((claim) => claim.ok).length, 1);
      const claimed = claims.find((claim) => claim.ok);
      assert.ok(claimed?.ok);
      if (!claimed?.ok) return;
      assert.equal(claimed.claimed.chunk.attempts, 1);
      assert.equal(await store.setRun(chunk.id, "run-1", 1), true);
      // A second run cannot overwrite the first.
      assert.equal(await store.setRun(chunk.id, "run-2", 1), true);
      assert.equal(await store.setRun(chunk.id, "run-3", 999), false);
      assert.equal(await store.setStage(chunk.id, "run-2", "TRANSCRIBING", now), true);

      const completed: ChunkRecord = {
        ...claimed.claimed.chunk,
        status: "COMPLETED",
        audioKey: "sources/a/audio.wav",
        transcriptKey: "sources/a/words.json",
        transcriptHash: "hash",
        wordCount: 12,
        observationsKey: "sources/a/obs.json",
        audioDurationSec: 600,
        audioBytes: 1000,
        sceneCount: 2,
        rmsPeak: -12,
        verifiedAt: now,
      };
      assert.deepEqual(
        await store.commitCompleted(chunk.id, "run-2", completed, now),
        { ok: true },
      );
      // Replay of the completion is refused, not overwritten.
      assert.deepEqual(
        await store.commitCompleted(chunk.id, "run-2", completed, now),
        { ok: false, reason: "superseded" },
      );

      // Two reconcilers read the same non-terminal snapshot; only one requeue.
      const stuck = await db.chunk.create({
        data: {
          sourceId: ids.sourceId,
          sectionId: ids.sectionId,
          index: 2,
          startSec: 1200,
          endSec: 1800,
          status: "FETCHING",
          attempts: 1,
          runId: "run-stuck",
          startedAt: new Date(now - 3_600_000),
        },
        select: { id: true },
      });
      const snapshot = await store.listNonTerminal(100);
      const target = snapshot.find((item) => item.chunk.id === stuck.id);
      assert.ok(target);
      if (!target) return;
      const requeues = await Promise.all([
        store.requeue(target, now, "stale claim recovered"),
        store.requeue(target, now, "stale claim recovered"),
      ]);
      assert.equal(requeues.filter(Boolean).length, 1);
      const requeued = await db.chunk.findUniqueOrThrow({
        where: { id: stuck.id },
        select: { status: true, runId: true },
      });
      assert.equal(requeued.status, "PENDING");
      assert.equal(requeued.runId, null);
    });

    await t.test("Modal reservations, releases and measured spend are atomic", async () => {
      const period = new Date(
        Date.UTC(2042, 0, 1) + Math.floor(Math.random() * 1_000_000_000),
      );
      const store = createPrismaModalLedgerStore(db);

      await Promise.all(
        Array.from({ length: 20 }, () =>
          store.reserve!({ periodStart: period, usd: 0.0001 }),
        ),
      );
      assert.equal(await store.reservedUsd!(period), 0.002);

      // Two concurrent releases of one hold must leave zero, never a negative.
      const releases = await Promise.all([
        store.release!({ periodStart: period, usd: 0.002 }),
        store.release!({ periodStart: period, usd: 0.002 }),
      ]);
      void releases;
      assert.equal(await store.reservedUsd!(period), 0);

      await Promise.all(
        Array.from({ length: 10 }, () =>
          store.record({ periodStart: period, gpuSeconds: 1.5, usdSpent: 0.0001 }),
        ),
      );
      assert.equal(await store.monthToDateUsd(period), 0.001);
      const row = await db.quotaLedger.findUniqueOrThrow({
        where: {
          provider_periodStart: { provider: MODAL_PROVIDER, periodStart: period },
        },
        select: { requests: true, gpuSeconds: true },
      });
      assert.equal(row.requests, 10);
      assert.equal(row.gpuSeconds, 15);
    });

    await t.test("concurrent replays of one measured run record spend once", async () => {
      const period = new Date(
        Date.UTC(2042, 1, 1) + Math.floor(Math.random() * 1_000_000_000),
      );
      const store = createPrismaModalLedgerStore(db);
      const key = unique("modal-measured");
      const input = {
        periodStart: period,
        gpuSeconds: 7.5,
        usdSpent: 0.0041,
        idempotencyKey: key,
      };

      const results = await Promise.all([
        store.record(input),
        store.record(input),
        store.record(input),
      ]);
      const duplicates = results.filter(
        (result) => result !== undefined && result.duplicate === true,
      ).length;
      assert.equal(duplicates, 2);
      assert.equal(await store.monthToDateUsd(period), 0.0041);
      const row = await db.quotaLedger.findUniqueOrThrow({
        where: {
          provider_periodStart: { provider: MODAL_PROVIDER, periodStart: period },
        },
        select: { requests: true, gpuSeconds: true },
      });
      assert.equal(row.requests, 1);
      assert.equal(row.gpuSeconds, 7.5);
      assert.equal(
        await db.auditEvent.count({ where: { id: key } }),
        1,
      );
    });

    await t.test("an approval confirmation is consumed exactly once", async () => {
      const owner = await user();
      const ids = await seedSource(db, owner);
      const approval = await db.approval.create({
        data: {
          sourceId: ids.sourceId,
          sectionId: ids.sectionId,
          kind: "MODAL_SECTION",
          operation: `test-${RUN}`,
          estimatedCostUsd: 0.2,
          estimatedRuntimeSec: 600,
          approvedAt: new Date(),
        },
        select: { id: true },
      });
      const store = createPrismaConfirmationStore(db);
      const now = Date.now();

      const found = await store.findUnconsumed({
        sourceId: ids.sourceId,
        sectionId: ids.sectionId,
        operation: `test-${RUN}`,
      });
      assert.equal(found?.id, approval.id);

      const consumed = await Promise.all([
        store.consume(approval.id, now),
        store.consume(approval.id, now),
        store.consume(approval.id, now),
      ]);
      assert.equal(consumed.filter(Boolean).length, 1);
      assert.equal(
        await store.findUnconsumed({
          sourceId: ids.sourceId,
          sectionId: ids.sectionId,
          operation: `test-${RUN}`,
        }),
        null,
      );
    });

    await t.test("a repeated Stripe checkout event adds credits once", async () => {
      const owner = await user();
      const customerId = unique("cus");
      await db.user.update({
        where: { id: owner },
        data: { stripeCustomerId: customerId, credits: 10 },
      });
      const packs = {
        small: "price_small_test",
        medium: "price_medium_test",
        large: "price_large_test",
      };
      const input = {
        eventId: unique("evt"),
        sessionId: unique("cs"),
        customerId,
        priceId: packs.medium,
        packs,
      };

      // Two concurrent deliveries of the same event: exactly one applies.
      const results = await Promise.all([
        applyCheckoutCredit(db, input),
        applyCheckoutCredit(db, input),
      ]);
      assert.equal(results.filter((result) => result.applied).length, 1);
      assert.equal(
        results.filter((result) => result.duplicate).length,
        1,
      );

      // A later retry is still a duplicate, not another credit grant.
      const retry = await applyCheckoutCredit(db, input);
      assert.equal(retry.duplicate, true);
      const row = await db.user.findUniqueOrThrow({
        where: { id: owner },
        select: { credits: true },
      });
      assert.equal(row.credits, 160);

      // An unknown price changes nothing and records no idempotency row.
      const unknown = await applyCheckoutCredit(db, {
        ...input,
        eventId: unique("evt-unknown"),
        priceId: "price_unknown_test",
      });
      assert.equal(unknown.applied, false);
      assert.equal(unknown.duplicate, false);
      const still = await db.user.findUniqueOrThrow({
        where: { id: owner },
        select: { credits: true },
      });
      assert.equal(still.credits, 160);
    });

    await t.test("a failed credit update rolls back its idempotency claim and can retry", async () => {
      const owner = await user();
      const customerId = unique("cus-missing");
      const eventId = unique("evt-retry");
      const packPrices = {
        small: "price_small_test",
        medium: "price_medium_test",
        large: "price_large_test",
      };
      const input = {
        eventId,
        sessionId: unique("cs-retry"),
        customerId,
        priceId: packPrices.small,
        packs: packPrices,
      };

      // No user owns this customer id yet, so the credit update throws after
      // the transaction inserted the idempotency row. Both must roll back.
      await assert.rejects(() => applyCheckoutCredit(db, input));
      assert.equal(
        await db.auditEvent.count({ where: { id: `stripe:${eventId}` } }),
        0,
      );

      // Once the customer exists, Stripe's retry applies the credits once.
      await db.user.update({
        where: { id: owner },
        data: { stripeCustomerId: customerId, credits: 10 },
      });
      const applied = await applyCheckoutCredit(db, input);
      assert.equal(applied.applied, true);
      const retried = await applyCheckoutCredit(db, input);
      assert.equal(retried.duplicate, true);
      const row = await db.user.findUniqueOrThrow({
        where: { id: owner },
        select: { credits: true },
      });
      assert.equal(row.credits, 60);
    });

    await t.test("upload lifecycle: begin, failed upload, confirm once and redact errors", async () => {
      const owner = await user();
      const stranger = await user();
      const signed: Array<{ key: string; contentType: string; sizeBytes: number; expiresInSec: number }> = [];

      const signPut = async (input: {
        key: string;
        contentType: string;
        sizeBytes: number;
        expiresInSec: number;
      }) => {
        signed.push(input);
        return `https://storage.example/bucket/${input.key}?X-Amz-Signature=test`;
      };

      const anonymous = await beginUpload({
        db,
        userId: null,
        input: { filename: "demo.mp4", contentType: "video/mp4", sizeBytes: 10, rightsConfirmed: true },
        signPut,
      });
      assert.equal(anonymous.ok, false);
      if (!anonymous.ok) assert.equal(anonymous.code, "UNAUTHORIZED");

      const noRights = await beginUpload({
        db,
        userId: owner,
        input: { filename: "demo.mp4", contentType: "video/mp4", sizeBytes: 10, rightsConfirmed: false },
        signPut,
      });
      assert.equal(noRights.ok, false);
      if (!noRights.ok) assert.equal(noRights.code, "RIGHTS_REQUIRED");

      const badType = await beginUpload({
        db,
        userId: owner,
        input: { filename: "demo.exe", contentType: "application/x-msdownload", sizeBytes: 10, rightsConfirmed: true },
        signPut,
      });
      assert.equal(badType.ok, false);
      if (!badType.ok) assert.equal(badType.code, "UNSUPPORTED_TYPE");

      // A signing failure must remove the CREATED row and must not leak the
      // storage URL or credentials from the provider error.
      const failedSign = await beginUpload({
        db,
        userId: owner,
        input: { filename: "secret.mp4", contentType: "video/mp4", sizeBytes: 10, rightsConfirmed: true },
        signPut: async () => {
          throw new Error(
            "PUT https://user:pass@storage.example/bucket/key?X-Amz-Signature=topsecret failed for Bearer super-secret-token",
          );
        },
      });
      assert.equal(failedSign.ok, false);
      if (!failedSign.ok) {
        assert.equal(failedSign.code, "PRESIGN_FAILED");
        assert.doesNotMatch(failedSign.message, /topsecret|super-secret-token|user:pass/);
      }
      assert.equal(
        await db.source.count({ where: { userId: owner, title: "secret.mp4" } }),
        0,
      );

      const begun = await beginUpload({
        db,
        userId: owner,
        input: { filename: "clip.mp4", contentType: "video/mp4", sizeBytes: 123, rightsConfirmed: true },
        signPut,
      });
      assert.equal(begun.ok, true);
      if (!begun.ok) return;
      assert.equal(begun.expiresInSec, SIGNED_UPLOAD_EXPIRES_SEC);
      assert.equal(begun.expiresInSec, 600);
      assert.equal(begun.key, sourceOriginalKey(begun.sourceId));
      assert.equal(signed.length, 1);
      assert.deepEqual(signed[0], {
        key: begun.key,
        contentType: "video/mp4",
        sizeBytes: 123,
        expiresInSec: 600,
      });
      const created = await db.source.findUniqueOrThrow({
        where: { id: begun.sourceId },
        select: { status: true, sizeBytes: true, rightsConfirmedAt: true },
      });
      assert.equal(created.status, "CREATED");
      assert.equal(created.sizeBytes, 123n);
      assert.notEqual(created.rightsConfirmedAt, null);

      // A stranger or a failed/empty upload cannot turn it READY.
      const foreign = await confirmUpload({
        db,
        userId: stranger,
        sourceId: begun.sourceId,
        headObject: async () => ({ bytes: 123, contentType: "video/mp4" }),
      });
      assert.equal(foreign.ok, false);
      if (!foreign.ok) assert.equal(foreign.code, "SOURCE_NOT_FOUND");
      const missing = await confirmUpload({
        db,
        userId: owner,
        sourceId: begun.sourceId,
        headObject: async () => null,
      });
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.code, "NOT_UPLOADED");

      const storageFailure = await confirmUpload({
        db,
        userId: owner,
        sourceId: begun.sourceId,
        headObject: async () => {
          throw new Error("HEAD https://storage.example/bucket/key?X-Amz-Signature=leakme failed");
        },
      });
      assert.equal(storageFailure.ok, false);
      if (!storageFailure.ok) {
        assert.equal(storageFailure.code, "STORAGE_ERROR");
        assert.doesNotMatch(storageFailure.message, /leakme|X-Amz-Signature/);
      }
      const stillCreated = await db.source.findUniqueOrThrow({
        where: { id: begun.sourceId },
        select: { status: true },
      });
      assert.equal(stillCreated.status, "CREATED");
      assert.equal(
        await db.artifact.count({ where: { sourceId: begun.sourceId, kind: "source-original" } }),
        0,
      );

      // Confirm success then duplicate confirmation: one object, one artifact.
      const headOk = async () => ({ bytes: 123, contentType: "video/mp4" });
      assert.equal(
        (await confirmUpload({ db, userId: owner, sourceId: begun.sourceId, headObject: headOk })).ok,
        true,
      );
      assert.equal(
        (await confirmUpload({ db, userId: owner, sourceId: begun.sourceId, headObject: headOk })).ok,
        true,
      );
      assert.equal(
        await db.artifact.count({ where: { sourceId: begun.sourceId, kind: "source-original" } }),
        1,
      );
    });

    await t.test("upload confirmation enforces ownership, status and one artifact", async () => {
      const owner = await user();
      const stranger = await user();
      const source = await db.source.create({
        data: {
          userId: owner,
          kind: "UPLOAD",
          storageMode: "PERSISTED_UPLOAD",
          status: "CREATED",
          title: unique("upload"),
          sizeBytes: 100n,
        },
        select: { id: true },
      });
      const key = sourceOriginalKey(source.id);
      const matchingHead = async (requested: string) => {
        assert.equal(requested, key);
        return { bytes: 100, contentType: "video/mp4" };
      };

      const anonymous = await confirmUpload({
        db,
        userId: null,
        sourceId: source.id,
        headObject: matchingHead,
      });
      assert.equal(anonymous.ok, false);
      if (!anonymous.ok) assert.equal(anonymous.code, "UNAUTHORIZED");

      const foreign = await confirmUpload({
        db,
        userId: stranger,
        sourceId: source.id,
        headObject: matchingHead,
      });
      assert.equal(foreign.ok, false);
      if (!foreign.ok) assert.equal(foreign.code, "SOURCE_NOT_FOUND");

      const unknown = await confirmUpload({
        db,
        userId: owner,
        sourceId: unique("missing"),
        headObject: matchingHead,
      });
      assert.equal(unknown.ok, false);
      if (!unknown.ok) assert.equal(unknown.code, "SOURCE_NOT_FOUND");

      const absent = await confirmUpload({
        db,
        userId: owner,
        sourceId: source.id,
        headObject: async () => null,
      });
      assert.equal(absent.ok, false);
      if (!absent.ok) assert.equal(absent.code, "NOT_UPLOADED");

      const wrongSize = await confirmUpload({
        db,
        userId: owner,
        sourceId: source.id,
        headObject: async () => ({ bytes: 99, contentType: "video/mp4" }),
      });
      assert.equal(wrongSize.ok, false);
      if (!wrongSize.ok) assert.equal(wrongSize.code, "SIZE_MISMATCH");

      const storageError = await confirmUpload({
        db,
        userId: owner,
        sourceId: source.id,
        headObject: async () => {
          throw new Error("storage unavailable");
        },
      });
      assert.equal(storageError.ok, false);
      if (!storageError.ok) assert.equal(storageError.code, "STORAGE_ERROR");

      // Two concurrent confirmations must create one artifact, not two.
      const [first, second] = await Promise.all([
        confirmUpload({ db, userId: owner, sourceId: source.id, headObject: matchingHead }),
        confirmUpload({ db, userId: owner, sourceId: source.id, headObject: matchingHead }),
      ]);
      assert.equal(first.ok, true);
      assert.equal(second.ok, true);
      const ready = await db.source.findUniqueOrThrow({
        where: { id: source.id },
        select: { status: true, sizeBytes: true },
      });
      assert.equal(ready.status, "READY");
      assert.equal(ready.sizeBytes, 100n);
      assert.equal(
        await db.artifact.count({ where: { sourceId: source.id, kind: "source-original" } }),
        1,
      );

      // A later duplicate confirmation is still idempotent.
      const duplicate = await confirmUpload({
        db,
        userId: owner,
        sourceId: source.id,
        headObject: matchingHead,
      });
      assert.equal(duplicate.ok, true);
      assert.equal(
        await db.artifact.count({ where: { sourceId: source.id, kind: "source-original" } }),
        1,
      );

      // Once processing moved the source forward, confirmation cannot reset it.
      await db.source.update({
        where: { id: source.id },
        data: { status: "REVIEW" },
      });
      let headCalls = 0;
      const afterProcessing = await confirmUpload({
        db,
        userId: owner,
        sourceId: source.id,
        headObject: async (requested) => {
          headCalls += 1;
          return matchingHead(requested);
        },
      });
      assert.equal(afterProcessing.ok, false);
      if (!afterProcessing.ok) assert.equal(afterProcessing.code, "SOURCE_NOT_UPLOADABLE");
      assert.equal(headCalls, 0);
      const stillReview = await db.source.findUniqueOrThrow({
        where: { id: source.id },
        select: { status: true },
      });
      assert.equal(stillReview.status, "REVIEW");
    });

    await t.test("the budget advisory lock serializes concurrent transactions", async () => {
      const withLock = createPrismaBudgetLock(db);
      const order: string[] = [];
      await Promise.all([
        withLock(async () => {
          order.push("a-start");
          await new Promise((resolve) => setTimeout(resolve, 40));
          order.push("a-end");
        }),
        withLock(async () => {
          order.push("b-start");
          order.push("b-end");
        }),
      ]);
      // Whichever transaction wins the lock, its pair stays contiguous.
      assert.ok(
        order.join(",") === "a-start,a-end,b-start,b-end" ||
          order.join(",") === "b-start,b-end,a-start,a-end",
        `unexpected interleaving: ${order.join(",")}`,
      );
    });
  },
);
