import test from "node:test";
import assert from "node:assert/strict";

import { DAY_MS } from "../../src/lib/pipeline/retention.ts";
import type {
  RetentionArtifact,
  RetentionSourceState,
} from "../../src/lib/pipeline/retention.ts";
import {
  MAX_RETENTION_PER_RUN,
  createRetentionService,
} from "../../src/server/retention-service.ts";
import type { RetentionObjectRemover } from "../../src/server/retention-service.ts";
import type { RetentionStore } from "../../src/server/retention-store.ts";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const OLD = NOW - 40 * DAY_MS;

function artifact(
  overrides: Partial<RetentionArtifact> = {},
): RetentionArtifact {
  return {
    id: "artifact-1",
    sourceId: "source-1",
    kind: "source-original",
    s3Key: "sources/source-1/original",
    bytes: 1_000_000_000,
    createdAt: OLD,
    ...overrides,
  };
}

function source(
  overrides: Partial<RetentionSourceState> = {},
): RetentionSourceState {
  return {
    sourceId: "source-1",
    status: "DONE",
    unfinished: 0,
    ...overrides,
  };
}

interface HarnessOptions {
  state?: RetentionSourceState | null;
  artifacts?: RetentionArtifact[];
  failRemoveKeys?: readonly string[];
  failRowIds?: readonly string[];
}

function harness(options: HarnessOptions = {}) {
  const log: string[] = [];

  const store: RetentionStore = {
    async loadSourceState() {
      return options.state === undefined ? source() : options.state;
    },
    async listArtifacts() {
      return options.artifacts ?? [artifact()];
    },
    async removeArtifact({ artifactId }) {
      log.push(`row:${artifactId}`);
      if (options.failRowIds?.includes(artifactId) === true) return false;
      return true;
    },
  };

  const objects: RetentionObjectRemover = {
    async remove(key) {
      log.push(`object:${key}`);
      if (options.failRemoveKeys?.includes(key) === true) {
        throw new Error("network down");
      }
    },
  };

  const service = createRetentionService({
    store,
    objects,
    now: () => NOW,
  });

  return { service, log };
}

/* ------------------------------------------------------------------ preview */

test("preview reports what a sweep would remove", async () => {
  const { service } = harness();

  const result = await service.preview({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.sourceStatus, "DONE");
  assert.equal(result.plan.removable.length, 1);
  assert.equal(result.plan.removableBytes, 1_000_000_000);
  assert.equal(result.explanation, null);
});

test("preview explains an empty plan instead of showing a bare zero", async () => {
  const { service } = harness({
    state: source({ unfinished: 2 }),
  });

  const result = await service.preview({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.plan.removable.length, 0);
  assert.match(result.explanation ?? "", /awaiting a decision or a render/);
});

test("preview refuses a source the account cannot see", async () => {
  const { service } = harness({ state: null });

  const result = await service.preview({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SOURCE_NOT_FOUND");
});

/* ---------------------------------------------------------------------- run */

test("a sweep without explicit confirmation touches nothing", async () => {
  const { service, log } = harness();

  const result = await service.run({
    sourceId: "source-1",
    userId: "user-1",
    confirm: false,
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "CONFIRMATION_REQUIRED");
  assert.deepEqual(log, []);
});

test("a confirmed sweep deletes the object before its row", async () => {
  const { service, log } = harness();

  const result = await service.run({
    sourceId: "source-1",
    userId: "user-1",
    confirm: true,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.removed, 1);
  assert.equal(result.removedBytes, 1_000_000_000);
  assert.equal(result.attempted, 1);
  assert.equal(result.deferred, 0);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(log, ["object:sources/source-1/original", "row:artifact-1"]);
});

test("an object failure keeps the row and is reported, not swallowed", async () => {
  const { service, log } = harness({
    failRemoveKeys: ["sources/source-1/original"],
  });

  const result = await service.run({
    sourceId: "source-1",
    userId: "user-1",
    confirm: true,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.removed, 0);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0]?.message ?? "", /network down/);
  assert.deepEqual(log, ["object:sources/source-1/original"]);
});

test("a row failure is reported after the object is gone", async () => {
  const { service } = harness({ failRowIds: ["artifact-1"] });

  const result = await service.run({
    sourceId: "source-1",
    userId: "user-1",
    confirm: true,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.removed, 0);
  assert.equal(result.removedBytes, 0);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0]?.message ?? "", /row was already gone/);
});

test("one bad artefact does not stop the rest of the batch", async () => {
  const { service } = harness({
    artifacts: [
      artifact({ id: "a1", s3Key: "sources/source-1/one", bytes: 10 }),
      artifact({ id: "a2", s3Key: "sources/source-1/two", bytes: 20 }),
    ],
    failRemoveKeys: ["sources/source-1/one"],
  });

  const result = await service.run({
    sourceId: "source-1",
    userId: "user-1",
    confirm: true,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.removed, 1);
  assert.equal(result.removedBytes, 20);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]?.artifactId, "a1");
});

test("a sweep is capped and reports the remainder as deferred", async () => {
  const extra = 5;
  const artifacts = Array.from(
    { length: MAX_RETENTION_PER_RUN + extra },
    (_, index) =>
      artifact({
        id: `artifact-${index}`,
        s3Key: `sources/source-1/part-${index}`,
        bytes: 1,
      }),
  );
  const { service } = harness({ artifacts });

  const result = await service.run({
    sourceId: "source-1",
    userId: "user-1",
    confirm: true,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.attempted, MAX_RETENTION_PER_RUN);
  assert.equal(result.removed, MAX_RETENTION_PER_RUN);
  assert.equal(result.deferred, extra);
});

test("a source that is still unfinished sweeps nothing", async () => {
  const { service, log } = harness({
    state: source({ status: "SCANNING", unfinished: 3 }),
  });

  const result = await service.run({
    sourceId: "source-1",
    userId: "user-1",
    confirm: true,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.attempted, 0);
  assert.equal(result.removed, 0);
  assert.deepEqual(log, []);
});

test("a sweep on a missing source is refused after confirmation", async () => {
  const { service } = harness({ state: null });

  const result = await service.run({
    sourceId: "source-1",
    userId: "user-1",
    confirm: true,
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SOURCE_NOT_FOUND");
});

/* ------------------------------------------------------------------- window */

test("an explicit age window keeps an artefact inside it", async () => {
  const { service } = harness({
    artifacts: [artifact({ createdAt: NOW - DAY_MS })],
  });

  const result = await service.preview({
    sourceId: "source-1",
    userId: "user-1",
    maxAgeDays: 30,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.plan.removable.length, 0);
  assert.match(result.explanation ?? "", /newer than the retention window/);
});

test("a negative or non-finite window is refused rather than guessed", async () => {
  const { service } = harness();

  const negative = await service.preview({
    sourceId: "source-1",
    userId: "user-1",
    maxAgeDays: -1,
  });
  assert.equal(negative.ok, false);
  if (negative.ok) return;
  assert.equal(negative.code, "INVALID_POLICY");

  const notFinite = await service.run({
    sourceId: "source-1",
    userId: "user-1",
    confirm: true,
    maxAgeDays: Number.POSITIVE_INFINITY,
  });
  assert.equal(notFinite.ok, false);
  if (notFinite.ok) return;
  assert.equal(notFinite.code, "INVALID_POLICY");
});
