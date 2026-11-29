import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import { createPrismaStorageUsage } from "../../src/server/storage-usage.ts";

test("total usage sums the account's artefact bytes", async () => {
  const db = {
    artifact: {
      async aggregate(call: unknown) {
        assert.deepEqual((call as { where: unknown }).where, {
          source: { userId: "user-1" },
        });
        return { _sum: { bytes: BigInt(1_500_000_000) } };
      },
    },
  } as unknown as PrismaClient;

  const usage = await createPrismaStorageUsage(db).totalBytes("user-1");

  assert.equal(usage, 1_500_000_000);
});

test("no artefacts is zero, not a null leak", async () => {
  const db = {
    artifact: {
      async aggregate() {
        return { _sum: { bytes: null } };
      },
    },
  } as unknown as PrismaClient;

  const usage = await createPrismaStorageUsage(db).totalBytes("user-1");

  assert.equal(usage, 0);
});

test("sources are listed newest first with only the fields the guard needs", async () => {
  const db = {
    source: {
      async findMany(call: {
        where: unknown;
        orderBy: unknown;
        select: unknown;
      }) {
        assert.deepEqual(call.where, { userId: "user-1" });
        assert.deepEqual(call.orderBy, { createdAt: "desc" });
        assert.deepEqual(call.select, {
          id: true,
          title: true,
          status: true,
        });
        return [
          { id: "source-1", title: "A stream", status: "DONE" },
          { id: "source-2", title: null, status: "REVIEW" },
        ];
      },
    },
  } as unknown as PrismaClient;

  const sources = await createPrismaStorageUsage(db).sources("user-1");

  assert.deepEqual(sources, [
    { id: "source-1", title: "A stream", status: "DONE" },
    { id: "source-2", title: null, status: "REVIEW" },
  ]);
});
