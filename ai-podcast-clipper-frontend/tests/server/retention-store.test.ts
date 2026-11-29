import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import { createPrismaRetentionStore } from "../../src/server/retention-store.ts";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

test("a source that does not belong to the account is not found", async () => {
  let counted = false;
  const db = {
    source: {
      async findFirst() {
        return null;
      },
    },
    candidate: {
      async count() {
        counted = true;
        return 0;
      },
    },
    renderJob: {
      async count() {
        counted = true;
        return 0;
      },
    },
  } as unknown as PrismaClient;

  const state = await createPrismaRetentionStore(db).loadSourceState({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(state, null);
  assert.equal(counted, false);
});

test("unfinished counts candidates awaiting work plus live render jobs", async () => {
  const calls: Record<string, unknown> = {};
  const db = {
    source: {
      async findFirst(call: unknown) {
        calls.source = call;
        return { id: "source-1", status: "REVIEW" };
      },
    },
    candidate: {
      async count(call: unknown) {
        calls.candidate = call;
        return 2;
      },
    },
    renderJob: {
      async count(call: unknown) {
        calls.renderJob = call;
        return 1;
      },
    },
  } as unknown as PrismaClient;

  const state = await createPrismaRetentionStore(db).loadSourceState({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.deepEqual(state, {
    sourceId: "source-1",
    status: "REVIEW",
    unfinished: 3,
  });
  assert.deepEqual(
    (calls.candidate as { where: { status: { in: string[] } } }).where.status
      .in,
    ["PROPOSED", "APPROVED", "RENDER_FAILED"],
  );
  assert.deepEqual(
    (calls.renderJob as { where: { status: { in: string[] } } }).where.status
      .in,
    ["QUEUED", "RENDERING"],
  );
});

test("artefacts are mapped from BigInt bytes and Date timestamps", async () => {
  const db = {
    artifact: {
      async findMany(call: { where: unknown; orderBy: unknown }) {
        assert.deepEqual(call.where, {
          sourceId: "source-1",
          source: { userId: "user-1" },
        });
        assert.deepEqual(call.orderBy, { createdAt: "asc" });
        return [
          {
            id: "artifact-1",
            sourceId: "source-1",
            kind: "source-original",
            s3Key: "sources/source-1/original",
            bytes: BigInt(1_500_000_000),
            createdAt: new Date(NOW),
          },
        ];
      },
    },
  } as unknown as PrismaClient;

  const artifacts = await createPrismaRetentionStore(db).listArtifacts({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0]?.bytes, 1_500_000_000);
  assert.equal(artifacts[0]?.createdAt, NOW);
  assert.equal(artifacts[0]?.s3Key, "sources/source-1/original");
});

test("removing a row is scoped to the owner and reports a single delete", async () => {
  const calls: unknown[] = [];
  const db = {
    artifact: {
      async deleteMany(call: unknown) {
        calls.push(call);
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;

  const store = createPrismaRetentionStore(db);
  const removed = await store.removeArtifact({
    artifactId: "artifact-1",
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(removed, true);
  assert.deepEqual((calls[0] as { where: unknown }).where, {
    id: "artifact-1",
    sourceId: "source-1",
    source: { userId: "user-1" },
  });
});

test("a zero-row delete is not counted as removed", async () => {
  const db = {
    artifact: {
      async deleteMany() {
        return { count: 0 };
      },
    },
  } as unknown as PrismaClient;

  const removed = await createPrismaRetentionStore(db).removeArtifact({
    artifactId: "artifact-1",
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(removed, false);
});
