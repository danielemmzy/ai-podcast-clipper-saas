/**
 * The fixture's impure half, against fakes: copy-once, create-once, refuse
 * strangers, and report failures as typed refusals rather than thrown strings.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  FIXTURE_CHUNK_ID,
  FIXTURE_DESTINATION_KEY,
  FIXTURE_EXPECTED,
  FIXTURE_OWNER_ID,
  FIXTURE_SECTION_ID,
  FIXTURE_SOURCE_ID,
} from "../../src/lib/pipeline/fixture.ts";
import type {
  FixtureSnapshot,
  ObjectHead,
} from "../../src/lib/pipeline/fixture.ts";
import {
  prepareFixture,
  verifyStorageAndRows,
} from "../../src/server/fixture-service.ts";
import type {
  FixtureStore,
  ObjectStore,
} from "../../src/server/fixture-service.ts";

const SOURCE: ObjectHead = {
  exists: true,
  sizeBytes: FIXTURE_EXPECTED.sizeBytes,
  contentType: "video/mp4",
  etag: FIXTURE_EXPECTED.etag,
};

interface ObjectsOptions {
  source?: ObjectHead;
  destination?: ObjectHead;
  copyFails?: boolean;
  headFails?: boolean;
  rangeStatus?: number;
  rangeLength?: number;
}

function fakeObjects(
  options: ObjectsOptions = {},
  calls: string[] = [],
): ObjectStore {
  let destination = options.destination ?? { exists: false };
  return {
    async head(key) {
      if (options.headFails === true) throw new Error("network");
      calls.push(`head:${key}`);
      if (key === FIXTURE_DESTINATION_KEY) return destination;
      return options.source ?? SOURCE;
    },
    async copy(sourceKey, destinationKey) {
      calls.push(`copy:${sourceKey}->${destinationKey}`);
      if (options.copyFails === true) throw new Error("copy failed");
      destination = { ...SOURCE };
    },
    async rangeBytes(key, bytes) {
      calls.push(`range:${key}:${bytes}`);
      return {
        status: options.rangeStatus ?? 206,
        length: options.rangeLength ?? bytes,
        contentRange: `bytes 0-${bytes - 1}/${String(FIXTURE_EXPECTED.sizeBytes)}`,
      };
    },
  };
}

interface StoreOptions {
  ownerExists?: boolean;
  existingRows?: boolean;
  writeFails?: boolean;
  snapshot?: FixtureSnapshot | null;
}

function fakeStore(
  options: StoreOptions = {},
  calls: string[] = [],
): FixtureStore {
  return {
    async ownerExists() {
      calls.push("owner");
      return options.ownerExists ?? true;
    },
    async ensureRows() {
      calls.push("ensureRows");
      if (options.writeFails === true) throw new Error("transaction aborted");
      return options.existingRows === true
        ? {
            created: [],
            existed: [FIXTURE_SOURCE_ID, FIXTURE_SECTION_ID, FIXTURE_CHUNK_ID],
          }
        : {
            created: [FIXTURE_SOURCE_ID, FIXTURE_SECTION_ID, FIXTURE_CHUNK_ID],
            existed: [],
          };
    },
    async load() {
      calls.push("load");
      if (options.snapshot !== undefined) {
        if (options.snapshot === null) throw new Error("db down");
        return options.snapshot;
      }
      return {
        source: {
          id: FIXTURE_SOURCE_ID,
          userId: FIXTURE_OWNER_ID,
          kind: "UPLOAD",
          status: "READY",
          durationSec: 100,
          sizeBytes: BigInt(FIXTURE_EXPECTED.sizeBytes),
          deletedAt: null,
        },
        section: {
          id: FIXTURE_SECTION_ID,
          sourceId: FIXTURE_SOURCE_ID,
          index: 0,
          startSec: 0,
          endSec: 60,
        },
        chunk: {
          id: FIXTURE_CHUNK_ID,
          sourceId: FIXTURE_SOURCE_ID,
          sectionId: FIXTURE_SECTION_ID,
          index: 0,
          startSec: 0,
          endSec: 60,
          status: "PENDING",
          attempts: 0,
          transcriptKey: null,
          audioKey: null,
        },
      };
    },
  };
}

const base = {
  ownerId: FIXTURE_OWNER_ID,
  startSec: 0,
  endSec: 60,
  durationSec: 100,
};

describe("prepareFixture", () => {
  it("copies an absent destination and creates the rows", async () => {
    const calls: string[] = [];
    const outcome = await prepareFixture({
      ...base,
      objects: fakeObjects({}, calls),
      store: fakeStore({}, calls),
    });

    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.copy, "copied");
    assert.deepEqual(outcome.created, [
      FIXTURE_SOURCE_ID,
      FIXTURE_SECTION_ID,
      FIXTURE_CHUNK_ID,
    ]);
    assert.equal(outcome.range.status, 206);
    assert.equal(outcome.range.length, 1024);
    assert.ok(
      calls.includes(
        `copy:39f65115-6dc0-4629-a0d5-109599f6dfa2/original.mp4->${FIXTURE_DESTINATION_KEY}`,
      ),
    );
  });

  it("reuses an existing destination and existing rows without copying or writing", async () => {
    const calls: string[] = [];
    const outcome = await prepareFixture({
      ...base,
      objects: fakeObjects({ destination: { ...SOURCE } }, calls),
      store: fakeStore({ existingRows: true }, calls),
    });

    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.copy, "reused");
    assert.deepEqual(outcome.created, []);
    assert.deepEqual(outcome.existed, [
      FIXTURE_SOURCE_ID,
      FIXTURE_SECTION_ID,
      FIXTURE_CHUNK_ID,
    ]);
    assert.ok(
      !calls.some((call) => call.startsWith("copy:")),
      "must not copy twice",
    );
  });

  it("refuses to overwrite an unrelated destination", async () => {
    const outcome = await prepareFixture({
      ...base,
      objects: fakeObjects({ destination: { exists: true, sizeBytes: 42 } }),
      store: fakeStore(),
    });
    assert.equal(outcome.ok === false && outcome.code, "COPY_REFUSED");
    assert.match(outcome.ok === false ? outcome.message : "", /unrelated/);
  });

  it("reports a failed copy as COPY_FAILED and writes nothing", async () => {
    const calls: string[] = [];
    const outcome = await prepareFixture({
      ...base,
      objects: fakeObjects({ copyFails: true }, calls),
      store: fakeStore({}, calls),
    });
    assert.equal(outcome.ok === false && outcome.code, "COPY_FAILED");
    assert.ok(
      !calls.includes("ensureRows"),
      "no rows are written when the copy failed",
    );
  });

  it("reports unreadable storage as STORAGE_UNAVAILABLE", async () => {
    const outcome = await prepareFixture({
      ...base,
      objects: fakeObjects({ headFails: true }),
      store: fakeStore(),
    });
    assert.equal(outcome.ok === false && outcome.code, "STORAGE_UNAVAILABLE");
  });

  it("refuses a destination that does not match after the copy", async () => {
    // The destination is absent when planned, then reports the wrong size once
    // copied — the case a real backend would produce if the copy silently
    // truncated.
    let destinationHeads = 0;
    const lying: ObjectStore = {
      async head(key) {
        if (key !== FIXTURE_DESTINATION_KEY) return SOURCE;
        destinationHeads += 1;
        return destinationHeads === 1
          ? { exists: false }
          : { exists: true, sizeBytes: 10, contentType: "video/mp4" };
      },
      async copy() {},
      async rangeBytes() {
        return { status: 206, length: 1024, contentRange: null };
      },
    };
    const outcome = await prepareFixture({
      ...base,
      objects: lying,
      store: fakeStore(),
    });
    assert.equal(outcome.ok === false && outcome.code, "DESTINATION_MISMATCH");
  });

  it("refuses a range read that is not 206 with 1024 bytes", async () => {
    for (const options of [{ rangeStatus: 200 }, { rangeLength: 512 }]) {
      const outcome = await prepareFixture({
        ...base,
        objects: fakeObjects(options),
        store: fakeStore(),
      });
      assert.equal(
        outcome.ok === false && outcome.code,
        "DESTINATION_MISMATCH",
      );
    }
  });

  it("refuses when the owner is missing", async () => {
    const outcome = await prepareFixture({
      ...base,
      objects: fakeObjects(),
      store: fakeStore({ ownerExists: false }),
    });
    assert.equal(outcome.ok === false && outcome.code, "MISSING_OWNER");
  });

  it("refuses a chunk range the media cannot cover", async () => {
    const outcome = await prepareFixture({
      ...base,
      durationSec: 50,
      objects: fakeObjects(),
      store: fakeStore(),
    });
    assert.equal(outcome.ok === false && outcome.code, "INVALID_RANGE");
  });

  it("reports a failed transaction as DATABASE_FAILED", async () => {
    const outcome = await prepareFixture({
      ...base,
      objects: fakeObjects(),
      store: fakeStore({ writeFails: true }),
    });
    assert.equal(outcome.ok === false && outcome.code, "DATABASE_FAILED");
  });
});

describe("verifyStorageAndRows", () => {
  it("accepts a complete fixture", async () => {
    const report = await verifyStorageAndRows({
      objects: fakeObjects({ destination: { ...SOURCE } }),
      store: fakeStore(),
    });
    assert.deepEqual(report.problems, []);
    assert.equal(report.range?.status, 206);
  });

  it("reports a missing destination object", async () => {
    const report = await verifyStorageAndRows({
      objects: fakeObjects(),
      store: fakeStore(),
    });
    assert.match(
      report.problems.join(" "),
      /is missing, so the worker has no media/,
    );
  });

  it("reports a range read that is not a partial response", async () => {
    const report = await verifyStorageAndRows({
      objects: fakeObjects({ destination: { ...SOURCE }, rangeStatus: 200 }),
      store: fakeStore(),
    });
    assert.match(report.problems.join(" "), /expected 206/);
  });

  it("reports a range read of the wrong length", async () => {
    const report = await verifyStorageAndRows({
      objects: fakeObjects({ destination: { ...SOURCE }, rangeLength: 10 }),
      store: fakeStore(),
    });
    assert.match(report.problems.join(" "), /expected 1024/);
  });

  it("reports missing rows without throwing", async () => {
    const report = await verifyStorageAndRows({
      objects: fakeObjects({ destination: { ...SOURCE } }),
      store: fakeStore({
        snapshot: { source: null, section: null, chunk: null },
      }),
    });
    assert.equal(report.problems.length, 3);
  });

  it("reports an unreachable database as a problem, not a crash", async () => {
    const report = await verifyStorageAndRows({
      objects: fakeObjects({ destination: { ...SOURCE } }),
      store: fakeStore({ snapshot: null }),
    });
    assert.match(report.problems.join(" "), /could not be read/);
  });

  it("never writes anything: verification only calls head, range and load", async () => {
    const calls: string[] = [];
    await verifyStorageAndRows({
      objects: fakeObjects({ destination: { ...SOURCE } }, calls),
      store: fakeStore({}, calls),
    });
    assert.ok(
      !calls.some((call) => call.startsWith("copy:")),
      "no copy during verify",
    );
    assert.ok(!calls.includes("ensureRows"), "no writes during verify");
    assert.ok(calls.includes("load"));
  });
});
