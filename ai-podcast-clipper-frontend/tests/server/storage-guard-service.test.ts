import test from "node:test";
import assert from "node:assert/strict";

import { DAY_MS } from "../../src/lib/pipeline/retention.ts";
import type {
  RetentionArtifact,
  RetentionSourceState,
} from "../../src/lib/pipeline/retention.ts";
import { createStorageGuardService } from "../../src/server/storage-guard-service.ts";
import type { RetentionStore } from "../../src/server/retention-store.ts";
import type {
  StorageSource,
  StorageUsageReader,
} from "../../src/server/storage-usage.ts";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const OLD = NOW - 40 * DAY_MS;
const GB = 1_000_000_000;

function artifact(
  overrides: Partial<RetentionArtifact> = {},
): RetentionArtifact {
  return {
    id: "artifact-1",
    sourceId: "source-1",
    kind: "source-original",
    s3Key: "sources/source-1/original",
    bytes: 1 * GB,
    createdAt: OLD,
    ...overrides,
  };
}

interface SourceFixture {
  state: RetentionSourceState | null;
  artifacts: RetentionArtifact[];
}

function harness(options: {
  usedBytes: number;
  sources: StorageSource[];
  retention: Record<string, SourceFixture>;
}) {
  const usage: StorageUsageReader = {
    async totalBytes() {
      return options.usedBytes;
    },
    async sources() {
      return options.sources;
    },
  };

  const retention: RetentionStore = {
    async loadSourceState({ sourceId }) {
      return options.retention[sourceId]?.state ?? null;
    },
    async listArtifacts({ sourceId }) {
      return options.retention[sourceId]?.artifacts ?? [];
    },
    async removeArtifact() {
      return true;
    },
  };

  return createStorageGuardService({
    usage,
    retention,
    now: () => NOW,
  });
}

const SOURCE_ROW: StorageSource = {
  id: "source-1",
  title: "A long stream",
  status: "DONE",
};

test("a healthy account reports usage and what could be pruned", async () => {
  const guard = harness({
    usedBytes: 2 * GB,
    sources: [SOURCE_ROW],
    retention: {
      "source-1": {
        state: { sourceId: "source-1", status: "DONE", unfinished: 0 },
        artifacts: [
          artifact(),
          artifact({
            id: "audio",
            kind: "chunk-audio",
            s3Key: "chunks/source-1/0/audio.m4a",
            bytes: 100,
          }),
        ],
      },
    },
  });

  const result = await guard.check({ userId: "user-1" });

  assert.equal(result.ok, true);
  assert.equal(result.budget.level, "ok");
  assert.equal(result.budget.usedBytes, 2 * GB);
  assert.equal(result.prunable.totalBytes, 1 * GB + 100);
  assert.deepEqual(result.prunable.groups, [
    { kind: "source-original", bytes: 1 * GB, count: 1 },
    { kind: "chunk-audio", bytes: 100, count: 1 },
  ]);
  assert.deepEqual(result.prunable.sources, [
    {
      sourceId: "source-1",
      title: "A long stream",
      status: "DONE",
      removableBytes: 1 * GB + 100,
      removableCount: 2,
    },
  ]);
});

test("an upload that would cross the allowance is refused with a prune list", async () => {
  const guard = harness({
    usedBytes: 9.8 * GB,
    sources: [SOURCE_ROW],
    retention: {
      "source-1": {
        state: { sourceId: "source-1", status: "DONE", unfinished: 0 },
        artifacts: [artifact()],
      },
    },
  });

  const result = await guard.check({
    userId: "user-1",
    incomingBytes: 0.5 * GB,
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "OVER_ALLOWANCE");
  assert.match(result.message, /over/);
  assert.equal(result.budget.afterBytes, 10.3 * GB);
  assert.equal(result.prunable.sources.length, 1);
});

test("a source with nothing removable is not suggested", async () => {
  const guard = harness({
    usedBytes: 1 * GB,
    sources: [
      { id: "source-1", title: null, status: "SCANNING" },
      { id: "source-2", title: "Idle", status: "REVIEW" },
    ],
    retention: {
      "source-1": {
        state: { sourceId: "source-1", status: "SCANNING", unfinished: 1 },
        artifacts: [artifact()],
      },
      "source-2": {
        state: { sourceId: "source-2", status: "REVIEW", unfinished: 0 },
        artifacts: [],
      },
    },
  });

  const result = await guard.check({ userId: "user-1" });

  assert.equal(result.ok, true);
  assert.deepEqual(result.prunable.sources, []);
  assert.deepEqual(result.prunable.groups, []);
});

test("a source row that disappeared during the sweep is skipped", async () => {
  const guard = harness({
    usedBytes: 1 * GB,
    sources: [{ id: "source-1", title: "Gone", status: "DONE" }],
    retention: {
      "source-1": { state: null, artifacts: [artifact()] },
    },
  });

  const result = await guard.check({ userId: "user-1" });

  assert.equal(result.ok, true);
  assert.deepEqual(result.prunable.sources, []);
});

test("the warn band is reported without refusing", async () => {
  const guard = harness({
    usedBytes: 9.1 * GB,
    sources: [],
    retention: {},
  });

  const result = await guard.check({ userId: "user-1" });

  assert.equal(result.ok, true);
  assert.equal(result.budget.level, "warn");
});

test("a custom allowance is honoured", async () => {
  const guard = harness({
    usedBytes: 600,
    sources: [],
    retention: {},
  });

  const result = await createStorageGuardService({
    usage: {
      async totalBytes() {
        return 600;
      },
      async sources() {
        return [];
      },
    },
    retention: {
      async loadSourceState() {
        return null;
      },
      async listArtifacts() {
        return [];
      },
      async removeArtifact() {
        return true;
      },
    },
    allowanceBytes: 500,
    now: () => NOW,
  }).check({ userId: "user-1" });

  assert.equal(result.ok, false);
  assert.equal(result.budget.allowanceBytes, 500);

  // The default guard would consider the same usage comfortably safe.
  const normal = await guard.check({ userId: "user-1" });
  assert.equal(normal.ok, true);
});
