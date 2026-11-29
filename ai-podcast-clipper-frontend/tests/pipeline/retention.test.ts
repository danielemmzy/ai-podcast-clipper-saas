import test from "node:test";
import assert from "node:assert/strict";

import {
  DAY_MS,
  DEFAULT_RETENTION_POLICY,
  explainEmptyPlan,
  isAppOwnedKey,
  planRetention,
} from "../../src/lib/pipeline/retention.ts";
import type {
  RetentionArtifact,
  RetentionSourceState,
} from "../../src/lib/pipeline/retention.ts";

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

test("a resolved source's stored original is removable", () => {
  const plan = planRetention({
    artifacts: [artifact()],
    sources: [source()],
    now: NOW,
  });

  assert.equal(plan.removable.length, 1);
  assert.equal(plan.removableBytes, 1_000_000_000);
  assert.equal(plan.storedBytes, 1_000_000_000);
});

test("clips and transcripts are never retention candidates", () => {
  const plan = planRetention({
    artifacts: [
      artifact({ id: "clip", kind: "clip", s3Key: "clips/a.mp4", bytes: 5 }),
      artifact({
        id: "transcript",
        kind: "transcript",
        s3Key: "chunks/a/transcript.json",
        bytes: 7,
      }),
    ],
    sources: [source()],
    now: NOW,
  });

  assert.deepEqual(plan.removable, []);
  assert.equal(plan.storedBytes, 12);
  assert.deepEqual(
    plan.kept.map((entry) => entry.reason),
    ["not-retained-kind"],
  );
  assert.equal(plan.kept[0]?.count, 2);
});

test("a source with an unfinished candidate keeps its copy", () => {
  const plan = planRetention({
    artifacts: [artifact()],
    sources: [source({ unfinished: 1 })],
    now: NOW,
  });

  assert.deepEqual(plan.removable, []);
  assert.equal(plan.kept[0]?.reason, "source-unfinished");
});

test("a source that is still scanning keeps its copy even with no candidates", () => {
  const plan = planRetention({
    artifacts: [artifact()],
    sources: [source({ status: "SCANNING", unfinished: 0 })],
    now: NOW,
  });

  assert.deepEqual(plan.removable, []);
  assert.equal(plan.kept[0]?.reason, "source-unfinished");
});

test("a review-stage source with nothing left to render is idle", () => {
  const plan = planRetention({
    artifacts: [artifact()],
    sources: [source({ status: "REVIEW", unfinished: 0 })],
    now: NOW,
  });

  assert.equal(plan.removable.length, 1);
});

test("the age gate keeps a fresh artefact", () => {
  const plan = planRetention({
    artifacts: [artifact({ createdAt: NOW - DAY_MS })],
    sources: [source()],
    now: NOW,
    policy: { ...DEFAULT_RETENTION_POLICY, maxAgeDays: 30 },
  });

  assert.deepEqual(plan.removable, []);
  assert.equal(plan.kept[0]?.reason, "too-new");
});

test("a key outside the app namespace is refused, whatever the kind says", () => {
  const plan = planRetention({
    artifacts: [
      artifact({ s3Key: "personal/holiday.mp4" }),
      artifact({ id: "a2", s3Key: "../escape.mp4" }),
      artifact({ id: "a3", s3Key: "/absolute.mp4" }),
      artifact({ id: "a4", s3Key: "sources//double/original" }),
      artifact({ id: "a5", s3Key: "sources\\windows\\original" }),
    ],
    sources: [source()],
    now: NOW,
  });

  assert.deepEqual(plan.removable, []);
  assert.equal(plan.kept[0]?.reason, "outside-namespace");
  assert.equal(plan.kept[0]?.count, 5);
});

test("a missing source row is kept rather than guessed at", () => {
  const plan = planRetention({
    artifacts: [artifact({ sourceId: "gone" })],
    sources: [source()],
    now: NOW,
  });

  assert.deepEqual(plan.removable, []);
  assert.equal(plan.kept[0]?.reason, "source-missing");
});

test("only eligible artefacts are removed when a source mixes kinds", () => {
  const plan = planRetention({
    artifacts: [
      artifact({ id: "original", bytes: 100 }),
      artifact({
        id: "clip",
        kind: "clip",
        s3Key: "clips/source-1/candidate-1/job.mp4",
        bytes: 10,
      }),
    ],
    sources: [source()],
    now: NOW,
  });

  assert.deepEqual(
    plan.removable.map((entry) => entry.id),
    ["original"],
  );
  assert.equal(plan.removableBytes, 100);
  assert.equal(plan.storedBytes, 110);
});

test("the empty-plan explanation prefers the real blocker over a minor one", () => {
  const plan = planRetention({
    artifacts: [
      artifact({ id: "busy", sourceId: "busy-source" }),
      artifact({ id: "clip", kind: "clip", s3Key: "clips/a.mp4" }),
    ],
    sources: [source({ sourceId: "busy-source", unfinished: 2 })],
    now: NOW,
  });

  assert.match(explainEmptyPlan(plan), /awaiting a decision or a render/);
});

test("an empty source says so", () => {
  const plan = planRetention({
    artifacts: [],
    sources: [source()],
    now: NOW,
  });

  assert.equal(
    explainEmptyPlan(plan),
    "There is nothing stored for this source.",
  );
});

test("key ownership is a structural check, not a prefix guess", () => {
  assert.equal(isAppOwnedKey("sources/a/original"), true);
  assert.equal(isAppOwnedKey("chunks/a/segment.mp4"), true);
  assert.equal(isAppOwnedKey("clips/a.mp4"), true);
  assert.equal(isAppOwnedKey("sourcefiles/a.mp4"), false);
  assert.equal(isAppOwnedKey(" sources/a"), false);
  assert.equal(isAppOwnedKey("sources/a/./b"), false);
  assert.equal(isAppOwnedKey("https://example.com/a.mp4"), false);
});

test("an invalid policy or clock is refused", () => {
  const input = {
    artifacts: [],
    sources: [],
    now: NOW,
  };

  assert.throws(
    () =>
      planRetention({
        ...input,
        policy: { ...DEFAULT_RETENTION_POLICY, maxAgeDays: -1 },
      }),
    RangeError,
  );
  assert.throws(() => planRetention({ ...input, now: Number.NaN }), RangeError);
});
