/**
 * The dashboard's finished-clip list.
 *
 * The query is the access-control boundary, so the first test asserts the
 * owner filter is actually in it rather than trusting the caller.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PrismaClient } from "@prisma/client";

import { listFinishedClips } from "../../src/server/clips-service.ts";

interface JobRow {
  id: string;
  status: string;
  outputKey: string | null;
  completedAt: Date | null;
  candidate: {
    id: string;
    title: string;
    hook: string;
    startSec: number;
    endSec: number;
    source: { id: string; title: string | null; userId: string };
  };
}

/** Enough of Prisma's `findMany` to exercise the where/orderBy/take contract. */
function fakeDb(rows: JobRow[]) {
  const calls: unknown[] = [];
  const db = {
    renderJob: {
      findMany: async (args: {
        where: {
          status: string;
          outputKey: { not: null };
          candidate: { source: { userId: string } };
        };
        orderBy: { id: "desc" };
        take: number;
        select: unknown;
      }) => {
        calls.push(args);
        const userId = args.where.candidate.source.userId;
        return rows
          .filter(
            (row) =>
              row.status === args.where.status &&
              row.outputKey !== null &&
              row.candidate.source.userId === userId,
          )
          .sort((a, b) => (a.id < b.id ? 1 : -1))
          .slice(0, args.take);
      },
    },
  };
  return { db: db as unknown as PrismaClient, calls };
}

function job(overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: "job-a",
    status: "DONE",
    outputKey: "clips/a.mp4",
    completedAt: new Date("2026-12-09T10:00:00Z"),
    candidate: {
      id: "candidate-a",
      title: "The part about pricing",
      hook: "Nobody pays for the first one",
      startSec: 120,
      endSec: 150,
      source: { id: "source-1", title: "Episode 12", userId: "user-1" },
    },
    ...overrides,
  };
}

describe("listFinishedClips", () => {
  it("scopes the query to the owner", async () => {
    const { db, calls } = fakeDb([job()]);
    await listFinishedClips({ db }, { userId: "user-1" });
    const where = (calls[0] as { where: { candidate: { source: { userId: string } } } })
      .where;
    assert.equal(where.candidate.source.userId, "user-1");
  });

  it("returns only completed renders that have an object", async () => {
    const { db } = fakeDb([
      job({ id: "job-a", candidate: { ...job().candidate, id: "c-a" } }),
      job({ id: "job-b", status: "RENDERING", candidate: { ...job().candidate, id: "c-b" } }),
      job({ id: "job-c", outputKey: null, candidate: { ...job().candidate, id: "c-c" } }),
    ]);
    const rows = await listFinishedClips({ db }, { userId: "user-1" });
    assert.deepEqual(
      rows.map((row) => row.candidateId),
      ["c-a"],
    );
  });

  it("never returns another account's clip", async () => {
    const { db } = fakeDb([
      job({ id: "job-a" }),
      job({
        id: "job-b",
        candidate: {
          ...job().candidate,
          id: "c-other",
          source: { id: "source-2", title: "Other", userId: "user-2" },
        },
      }),
    ]);
    const rows = await listFinishedClips({ db }, { userId: "user-1" });
    assert.deepEqual(rows.map((row) => row.candidateId), ["candidate-a"]);
  });

  it("shows the newest render of a candidate once", async () => {
    const { db } = fakeDb([
      job({ id: "job-z", completedAt: new Date("2026-12-09T12:00:00Z") }),
      job({ id: "job-a", completedAt: new Date("2026-12-08T12:00:00Z") }),
    ]);
    const rows = await listFinishedClips({ db }, { userId: "user-1" });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.completedAt?.toISOString(), "2026-12-09T12:00:00.000Z");
  });

  it("returns newest first and honours the limit", async () => {
    const rows = ["a", "b", "c", "d"].map((id) =>
      job({
        id: `job-${id}`,
        candidate: { ...job().candidate, id: `candidate-${id}` },
      }),
    );
    const { db } = fakeDb(rows);
    const result = await listFinishedClips({ db }, { userId: "user-1", limit: 2 });
    assert.deepEqual(
      result.map((row) => row.candidateId),
      ["candidate-d", "candidate-c"],
    );
  });

  it("copies the clip facts the UI needs and nothing secret", async () => {
    const { db } = fakeDb([job()]);
    const [row] = await listFinishedClips({ db }, { userId: "user-1" });
    assert.deepEqual(row, {
      candidateId: "candidate-a",
      sourceId: "source-1",
      sourceTitle: "Episode 12",
      title: "The part about pricing",
      hook: "Nobody pays for the first one",
      startSec: 120,
      endSec: 150,
      completedAt: new Date("2026-12-09T10:00:00Z"),
    });
    assert.equal("outputKey" in (row as object), false);
  });

  it("falls back to a readable source title", async () => {
    const { db } = fakeDb([
      job({
        candidate: {
          ...job().candidate,
          source: { id: "source-1", title: null, userId: "user-1" },
        },
      }),
    ]);
    const [row] = await listFinishedClips({ db }, { userId: "user-1" });
    assert.equal(row?.sourceTitle, "Untitled source");
  });

  it("refuses a non-positive limit instead of returning nothing", async () => {
    const { db } = fakeDb([job()]);
    await assert.rejects(
      () => listFinishedClips({ db }, { userId: "user-1", limit: 0 }),
      RangeError,
    );
  });
});
