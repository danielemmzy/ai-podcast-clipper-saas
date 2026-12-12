import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import type { SelectedCandidate } from "../../src/lib/pipeline/selection.ts";
import { createPrismaCandidateStore } from "../../src/server/candidate-store.ts";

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

/* ------------------------------------------------------------ saveSelection */

interface SaveState {
  maxCandidates: number;
  existing: { chunkId: string; status: string }[];
  created: Record<string, unknown>[];
  deleted: unknown[];
  sectionUpdates: unknown[];
}

function saveDb(state: SaveState) {
  return {
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(this);
    },
    source: {
      async findUnique() {
        return { id: "source-1", maxCandidates: state.maxCandidates };
      },
    },
    candidate: {
      async count() {
        return state.existing.length;
      },
      async deleteMany(call: unknown) {
        state.deleted.push(call);
        return { count: 0 };
      },
      async createMany(call: { data: Record<string, unknown>[] }) {
        state.created.push(...call.data);
        return { count: call.data.length };
      },
    },
    section: {
      async findMany() {
        return [{ id: "section-1" }];
      },
      async update(call: unknown) {
        state.sectionUpdates.push(call);
        return call;
      },
    },
  } as unknown as PrismaClient;
}

test("a save writes only the rows that fit under the source cap", async () => {
  const state: SaveState = {
    maxCandidates: 40,
    existing: Array.from({ length: 39 }, () => ({
      chunkId: "old-chunk",
      status: "PROPOSED",
    })),
    created: [],
    deleted: [],
    sectionUpdates: [],
  };
  const store = createPrismaCandidateStore(saveDb(state));

  const result = await store.saveSelection({
    sourceId: "source-1",
    selection: {
      selected: [
        selected("a", 1, "chunk-1", 100),
        selected("b", 2, "chunk-1", 200),
      ],
    },
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.accepted, 1);
  assert.equal(result.dropped, 1);
  assert.equal(result.remaining, 0);
  assert.equal(state.created.length, 1);
  assert.equal(state.created[0]?.title, "Title a");
  assert.deepEqual(state.deleted[0], {
    where: { chunkId: { in: ["chunk-1"] }, status: "PROPOSED" },
  });
  assert.equal(state.sectionUpdates.length, 1);
});

test("a save that replaces a chunk deletes only proposed rows", async () => {
  const state: SaveState = {
    maxCandidates: 40,
    existing: [],
    created: [],
    deleted: [],
    sectionUpdates: [],
  };
  const store = createPrismaCandidateStore(saveDb(state));

  await store.saveSelection({
    sourceId: "source-1",
    selection: { selected: [selected("a", 1, "chunk-1", 100)] },
  });

  const deleted = state.deleted[0] as { where: { status: string } };
  assert.equal(deleted.where.status, "PROPOSED");
});

test("a re-rank can clear a chunk that lost every proposal", async () => {
  const state: SaveState = {
    maxCandidates: 40,
    existing: [],
    created: [],
    deleted: [],
    sectionUpdates: [],
  };
  const store = createPrismaCandidateStore(saveDb(state));

  const result = await store.saveSelection({
    sourceId: "source-1",
    selection: { selected: [selected("b", 1, "chunk-2", 700)] },
    rewriteChunkIds: ["chunk-1"],
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(state.deleted[0], {
    where: {
      chunkId: { in: ["chunk-1", "chunk-2"] },
      status: "PROPOSED",
    },
  });
  assert.deepEqual(result.replacedChunks, ["chunk-1", "chunk-2"]);
});

test("an empty selection writes nothing", async () => {
  const state: SaveState = {
    maxCandidates: 40,
    existing: [],
    created: [],
    deleted: [],
    sectionUpdates: [],
  };
  const store = createPrismaCandidateStore(saveDb(state));

  const result = await store.saveSelection({
    sourceId: "source-1",
    selection: { selected: [] },
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.accepted, 0);
  assert.equal(state.created.length, 0);
  assert.equal(state.deleted.length, 0);
});

/* --------------------------------------------------------------- applyReview */

/** The version the store reads and repeats in its compare-and-swap. */
const UPDATED_AT = new Date("2026-12-10T09:00:00.000Z");

function reviewDb(
  row: {
    status: string;
    startSec: number;
    endSec: number;
    userStartSec: number | null;
    userEndSec: number | null;
    title?: string;
    description?: string;
  },
  options: { conflict?: boolean } = {},
) {
  const writes: {
    feedback: unknown[];
    updates: unknown[];
  } = {
    feedback: [],
    updates: [],
  };
  const db = {
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(this);
    },
    candidate: {
      async findFirst() {
        return {
          id: "candidate-1",
          title: "Original title",
          description: "Original description",
          updatedAt: UPDATED_AT,
          ...row,
          source: { durationSec: 3_600, minClipSec: 20, maxClipSec: 45 },
        };
      },
      // The store writes only through a conditional `updateMany`; a plain
      // `update` is deliberately absent so a regression fails loudly.
      async updateMany(call: unknown) {
        writes.updates.push(call);
        return { count: options.conflict === true ? 0 : 1 };
      },
    },
    feedback: {
      async create(call: unknown) {
        writes.feedback.push(call);
        return call;
      },
    },
  } as unknown as PrismaClient;
  return { db, writes };
}

test("approving through the store writes feedback and the approved status", async () => {
  const { db, writes } = reviewDb({
    status: "PROPOSED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
  });
  const store = createPrismaCandidateStore(db);

  const result = await store.applyReview({
    userId: "user-1",
    candidateId: "candidate-1",
    action: "approve",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.status, "APPROVED");
  assert.equal(result.noop, false);
  assert.equal(writes.feedback.length, 1);
  // The write is conditional on the state the transaction read, so it cannot
  // overwrite a decision or render claim that landed in between.
  assert.deepEqual(writes.updates[0], {
    where: {
      id: "candidate-1",
      status: "PROPOSED",
      updatedAt: UPDATED_AT,
    },
    data: { status: "APPROVED", userStartSec: null, userEndSec: null },
  });
});

test("a nudge through the store persists snapped bounds and resets approval", async () => {
  const { db, writes } = reviewDb({
    status: "APPROVED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
  });
  const store = createPrismaCandidateStore(db);

  const result = await store.applyReview({
    userId: "user-1",
    candidateId: "candidate-1",
    action: "nudge",
    startSec: 100.1,
    endSec: 129.9,
    words: [
      { word: "we", start: 99.8, end: 100.5 },
      { word: "won", start: 129.8, end: 130.4 },
    ],
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.status, "PROPOSED");
  assert.equal(result.startSec, 99.8);
  assert.equal(result.endSec, 130.4);
  assert.equal(writes.feedback.length, 1);
});

test("a nudge without words is refused by the store, not written", async () => {
  const { db, writes } = reviewDb({
    status: "PROPOSED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
  });
  const store = createPrismaCandidateStore(db);

  const result = await store.applyReview({
    userId: "user-1",
    candidateId: "candidate-1",
    action: "nudge",
    startSec: 100,
    endSec: 130,
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "REVIEW_REJECTED");
  assert.match(result.message, /Word timings/);
  assert.equal(writes.feedback.length, 0);
  assert.equal(writes.updates.length, 0);
});

test("a missing source duration blocks review instead of guessing", async () => {
  const db = {
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(this);
    },
    candidate: {
      async findFirst() {
        return {
          id: "candidate-1",
          status: "PROPOSED",
          startSec: 100,
          endSec: 130,
          userStartSec: null,
          userEndSec: null,
          source: { durationSec: null, minClipSec: 20, maxClipSec: 45 },
        };
      },
    },
  } as unknown as PrismaClient;
  const store = createPrismaCandidateStore(db);

  const result = await store.applyReview({
    userId: "user-1",
    candidateId: "candidate-1",
    action: "approve",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SOURCE_DURATION_UNKNOWN");
});

/* -------------------------------------------------------------------- edit */

test("editing an approved candidate's title resets it to proposed", async () => {
  const { db, writes } = reviewDb({
    status: "APPROVED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
  });
  const store = createPrismaCandidateStore(db);

  const result = await store.applyReview({
    userId: "user-1",
    candidateId: "candidate-1",
    action: "edit",
    title: "  Better title  ",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.status, "PROPOSED");
  assert.equal(result.noop, false);
  assert.equal(result.startSec, 100);
  assert.deepEqual(writes.updates[0], {
    where: { id: "candidate-1", status: "APPROVED", updatedAt: UPDATED_AT },
    data: {
      status: "PROPOSED",
      title: "Better title",
      description: "Original description",
    },
  });
  assert.deepEqual(writes.feedback, [
    {
      data: {
        candidateId: "candidate-1",
        action: "edit",
        reason: "edited title",
      },
    },
  ]);
});

test("a description-only edit leaves the title alone", async () => {
  const { db, writes } = reviewDb({
    status: "PROPOSED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
  });
  const store = createPrismaCandidateStore(db);

  const result = await store.applyReview({
    userId: "user-1",
    candidateId: "candidate-1",
    action: "edit",
    description: "Corrected description.",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.status, "PROPOSED");
  const update = writes.updates[0] as { data: Record<string, unknown> };
  assert.equal(update.data.title, "Original title");
  assert.equal(update.data.description, "Corrected description.");
});

test("a no-op edit writes no row change and keeps the approval", async () => {
  const { db, writes } = reviewDb({
    status: "APPROVED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
  });
  const store = createPrismaCandidateStore(db);

  const result = await store.applyReview({
    userId: "user-1",
    candidateId: "candidate-1",
    action: "edit",
    title: "Original title",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.noop, true);
  assert.equal(result.status, "APPROVED");
  assert.equal(writes.updates.length, 0);
  assert.equal(writes.feedback.length, 0);
});

test("editing a rendered candidate is refused before any write", async () => {
  const { db, writes } = reviewDb({
    status: "RENDERED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
  });
  const store = createPrismaCandidateStore(db);

  const result = await store.applyReview({
    userId: "user-1",
    candidateId: "candidate-1",
    action: "edit",
    title: "New title",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "REVIEW_REJECTED");
  assert.match(result.message, /already been rendered/);
  assert.equal(writes.updates.length, 0);
  assert.equal(writes.feedback.length, 0);
});

test("an empty title never reaches the database", async () => {
  const { db, writes } = reviewDb({
    status: "PROPOSED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
  });
  const store = createPrismaCandidateStore(db);

  const result = await store.applyReview({
    userId: "user-1",
    candidateId: "candidate-1",
    action: "edit",
    title: "   ",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "REVIEW_REJECTED");
  assert.match(result.message, /cannot be empty/);
  assert.equal(writes.updates.length, 0);
  assert.equal(writes.feedback.length, 0);
});

/* ------------------------------------------------- edit vs render claim */

test("an edit cannot overwrite a render claim that landed after its read", async () => {
  // The transaction read `APPROVED`; a render claim then moved the row to
  // `RENDERED`. The compare-and-swap matches no row, so the stale write is
  // refused instead of writing `PROPOSED` over a job that already exists.
  const { db, writes } = reviewDb(
    {
      status: "APPROVED",
      startSec: 100,
      endSec: 130,
      userStartSec: null,
      userEndSec: null,
    },
    { conflict: true },
  );
  const store = createPrismaCandidateStore(db);

  const result = await store.applyReview({
    userId: "user-1",
    candidateId: "candidate-1",
    action: "edit",
    title: "New title",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "REVIEW_REJECTED");
  assert.match(result.message, /candidate changed/i);
  // No feedback row may claim an edit that was never applied.
  assert.equal(writes.feedback.length, 0);
});

test("an approval cannot be written over a render claim either", async () => {
  const { db, writes } = reviewDb(
    {
      status: "PROPOSED",
      startSec: 100,
      endSec: 130,
      userStartSec: null,
      userEndSec: null,
    },
    { conflict: true },
  );
  const store = createPrismaCandidateStore(db);

  const result = await store.applyReview({
    userId: "user-1",
    candidateId: "candidate-1",
    action: "approve",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "REVIEW_REJECTED");
  assert.equal(writes.feedback.length, 0);
});

/* ----------------------------------------------------------------- listReview */

function listDb(sourceStatus: string, renderJobs: unknown[] = []) {
  return {
    source: {
      async findFirst() {
        return {
          id: "source-1",
          title: "A long stream",
          kind: "TWITCH",
          status: sourceStatus,
          durationSec: 7_200,
          targetClips: 5,
          minClipSec: 20,
          maxClipSec: 45,
          brief: null,
          category: null,
          lastError: null,
          sections: [
            {
              id: "section-1",
              index: 0,
              startSec: 0,
              endSec: 3_600,
              chunks: [
                {
                  id: "chunk-1",
                  index: 0,
                  startSec: 0,
                  endSec: 600,
                  status: "COMPLETED",
                  attempts: 1,
                  lastError: null,
                  verifiedAt: new Date("2026-01-01T00:00:00.000Z"),
                  draftedAt: new Date("2026-01-01T00:05:00.000Z"),
                  draftError: null,
                  candidates: [
                    {
                      id: "candidate-1",
                      chunkId: "chunk-1",
                      startSec: 100,
                      endSec: 130,
                      userStartSec: null,
                      userEndSec: null,
                      hook: "Hook",
                      title: "Title",
                      description: "Description",
                      category: "story",
                      score: 0.8,
                      rank: 1,
                      status: "APPROVED",
                      scores: { total: 0.8 },
                      evidence: { transcript: "line" },
                      renderJobs,
                    },
                  ],
                },
                {
                  id: "chunk-2",
                  index: 1,
                  startSec: 600,
                  endSec: 1_200,
                  status: "FAILED",
                  attempts: 4,
                  lastError: "worker unavailable",
                  verifiedAt: null,
                  draftedAt: null,
                  draftError: null,
                  candidates: [],
                },
              ],
            },
          ],
        };
      },
    },
  } as unknown as PrismaClient;
}

test("listReview derives counts and states from real rows", async () => {
  const store = createPrismaCandidateStore(listDb("SCANNING"));

  const view = await store.listReview({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.ok(view);
  if (view === null) return;
  assert.equal(view.totals.chunksTotal, 2);
  assert.equal(view.totals.chunksCompleted, 1);
  assert.equal(view.totals.chunksFailed, 1);
  assert.equal(view.totals.candidatesTotal, 1);
  assert.equal(view.totals.approved, 1);
  assert.equal(view.sections[0]?.state, "attention");
  assert.equal(view.sections[0]?.chunks[1]?.lastError, "worker unavailable");
  assert.equal(view.paused, null);
});

test("a quota pause explains itself without inventing progress", async () => {
  const store = createPrismaCandidateStore(listDb("PAUSED_QUOTA"));

  const view = await store.listReview({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.ok(view);
  if (view === null) return;
  assert.equal(view.paused?.code, "PAUSED_QUOTA");
  assert.match(view.paused?.detail ?? "", /No paid model/);
  assert.equal(view.sections[0]?.chunksCompleted, 1);
});

test("the newest render job is exposed, and only whether a clip exists", async () => {
  const store = createPrismaCandidateStore(
    listDb("RENDERING", [
      {
        id: "job-1",
        status: "DONE",
        outputKey: "clips/source-1/candidate-1/job-1.mp4",
        error: null,
        attempts: 1,
        completedAt: new Date("2026-11-28T12:00:00.000Z"),
      },
    ]),
  );

  const view = await store.listReview({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.ok(view);
  if (view === null) return;
  const candidate = view.sections[0]?.chunks[0]?.candidates[0];
  assert.equal(candidate?.render?.status, "DONE");
  // The client learns that a verified clip exists, not its private key.
  assert.equal(candidate?.render?.hasClip, true);
  assert.equal(
    (candidate?.render as { outputKey?: unknown } | null)?.outputKey,
    undefined,
  );
  assert.equal(candidate?.render?.completedAt, "2026-11-28T12:00:00.000Z");
});

test("another user's source is not visible", async () => {
  const db = {
    source: {
      async findFirst() {
        return null;
      },
    },
  } as unknown as PrismaClient;
  const store = createPrismaCandidateStore(db);

  assert.equal(
    await store.listReview({ sourceId: "source-1", userId: "someone-else" }),
    null,
  );
});

/* ------------------------------------------------------------ claimForRender */

test("only one render claim can consume an approval", async () => {
  let claims = 1;
  const db = {
    candidate: {
      async updateMany() {
        if (claims === 0) return { count: 0 };
        claims -= 1;
        return { count: 1 };
      },
      async findUniqueOrThrow() {
        return {
          id: "candidate-1",
          status: "RENDERED",
          startSec: 100,
          endSec: 130,
          userStartSec: 99.8,
          userEndSec: 130.4,
        };
      },
      async findFirst() {
        return { status: "RENDERED" };
      },
    },
  } as unknown as PrismaClient;
  const store = createPrismaCandidateStore(db);

  const first = await store.claimForRender({
    userId: "user-1",
    candidateId: "candidate-1",
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.startSec, 99.8);

  const second = await store.claimForRender({
    userId: "user-1",
    candidateId: "candidate-1",
  });
  assert.equal(second.ok, false);
  if (second.ok) return;
  assert.equal(second.code, "ALREADY_CONSUMED");
});

test("a proposed candidate is refused before any render work", async () => {
  const db = {
    candidate: {
      async updateMany() {
        return { count: 0 };
      },
      async findFirst() {
        return { status: "PROPOSED" };
      },
    },
  } as unknown as PrismaClient;
  const store = createPrismaCandidateStore(db);

  const result = await store.claimForRender({
    userId: "user-1",
    candidateId: "candidate-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "NOT_APPROVED");
});
