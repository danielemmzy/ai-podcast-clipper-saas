/**
 * Fixture decisions: what may be copied, and what the three rows must say.
 *
 * The copy rules exist to protect unrelated objects. A destination that merely
 * has the right size is still a stranger, and refusing it is the whole point.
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
  planFixtureRows,
  planObjectCopy,
  verifyFixture,
  verifyObject,
} from "../../src/lib/pipeline/fixture.ts";

const source = {
  exists: true,
  sizeBytes: FIXTURE_EXPECTED.sizeBytes,
  etag: FIXTURE_EXPECTED.etag,
  contentType: "video/mp4",
};
const absent = { exists: false };

describe("planObjectCopy", () => {
  it("copies when the destination is absent", () => {
    const decision = planObjectCopy(source, absent);
    assert.equal(decision.action, "copy");
  });

  it("reuses an existing destination that is the same object", () => {
    const decision = planObjectCopy(source, { ...source });
    assert.equal(decision.action, "reuse");
  });

  it("treats the ETag as optional when one side does not report it", () => {
    const decision = planObjectCopy(source, {
      exists: true,
      sizeBytes: FIXTURE_EXPECTED.sizeBytes,
    });
    assert.equal(decision.action, "reuse");
  });

  it("refuses when the source is missing", () => {
    const decision = planObjectCopy(absent, absent);
    assert.equal(decision.action, "refuse");
    assert.match(
      decision.action === "refuse" ? decision.reason : "",
      /does not exist/,
    );
  });

  it("refuses a source whose size is not the measured fixture", () => {
    const decision = planObjectCopy({ ...source, sizeBytes: 1234 }, absent);
    assert.equal(decision.action, "refuse");
    assert.match(
      decision.action === "refuse" ? decision.reason : "",
      /not the/,
    );
  });

  it("refuses a same-size destination with a different ETag", () => {
    const decision = planObjectCopy(source, {
      ...source,
      etag: "00000000000000000000000000000000",
    });
    assert.equal(decision.action, "refuse");
    assert.match(
      decision.action === "refuse" ? decision.reason : "",
      /different/,
    );
  });

  it("refuses a destination of a different size", () => {
    const decision = planObjectCopy(source, { exists: true, sizeBytes: 99 });
    assert.equal(decision.action, "refuse");
    assert.match(
      decision.action === "refuse" ? decision.reason : "",
      /unrelated/,
    );
  });

  it("normalises quoted and weak ETags before comparing", () => {
    const decision = planObjectCopy(
      { ...source, etag: `W/"${FIXTURE_EXPECTED.etag}"` },
      { ...source, etag: FIXTURE_EXPECTED.etag.toUpperCase() },
    );
    assert.equal(decision.action, "reuse");
  });
});

describe("verifyObject", () => {
  it("accepts the expected object", () => {
    assert.deepEqual(verifyObject(source, "destination"), []);
  });

  it("reports an absent object once", () => {
    assert.deepEqual(verifyObject(absent, "destination"), [
      "destination does not exist",
    ]);
  });

  it("reports a size mismatch", () => {
    const problems = verifyObject({ ...source, sizeBytes: 1 }, "destination");
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /bytes/);
  });

  it("reports a content-type mismatch but tolerates a missing one", () => {
    assert.match(
      verifyObject(
        { ...source, contentType: "application/octet-stream" },
        "destination",
      )[0] ?? "",
      /content type/,
    );
    assert.deepEqual(
      verifyObject({ ...source, contentType: undefined }, "destination"),
      [],
    );
  });
});

describe("planFixtureRows", () => {
  it("builds the three rows with fixed ids and the reviewed window", () => {
    const plan = planFixtureRows({
      ownerExists: true,
      sourceDurationSec: FIXTURE_EXPECTED.durationSec,
      startSec: 0,
      endSec: 60,
    });
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.rows.source.id, FIXTURE_SOURCE_ID);
    assert.equal(plan.rows.source.userId, FIXTURE_OWNER_ID);
    assert.equal(plan.rows.source.status, "READY");
    assert.equal(plan.rows.source.durationSec, 100);
    assert.equal(
      plan.rows.source.sizeBytes,
      BigInt(FIXTURE_EXPECTED.sizeBytes),
    );
    assert.equal(plan.rows.section.id, FIXTURE_SECTION_ID);
    assert.equal(plan.rows.chunk.id, FIXTURE_CHUNK_ID);
    assert.equal(plan.rows.chunk.status, "PENDING");
    assert.equal(plan.rows.chunk.attempts, 0);
    assert.equal(plan.rows.chunk.sectionId, FIXTURE_SECTION_ID);
    assert.equal(plan.rows.chunk.startSec, 0);
    assert.equal(plan.rows.chunk.endSec, 60);
  });

  it("refuses without an owner", () => {
    const plan = planFixtureRows({
      ownerExists: false,
      sourceDurationSec: 100,
      startSec: 0,
      endSec: 60,
    });
    assert.equal(plan.ok === false && plan.code, "MISSING_OWNER");
  });

  it("refuses when the duration was never measured", () => {
    const plan = planFixtureRows({
      ownerExists: true,
      sourceDurationSec: null,
      startSec: 0,
      endSec: 60,
    });
    assert.equal(plan.ok === false && plan.code, "SOURCE_DURATION_UNKNOWN");
  });

  it("refuses a range that ends past the media", () => {
    const plan = planFixtureRows({
      ownerExists: true,
      sourceDurationSec: 50,
      startSec: 0,
      endSec: 60,
    });
    assert.equal(plan.ok === false && plan.code, "INVALID_RANGE");
    assert.match(plan.ok === false ? plan.message : "", /only 50/);
  });

  it("refuses an empty or inverted range", () => {
    const cases: [number, number][] = [
      [0, 0],
      [10, 10],
      [60, 0],
      [-1, 30],
    ];
    for (const [startSec, endSec] of cases) {
      const plan = planFixtureRows({
        ownerExists: true,
        sourceDurationSec: 100,
        startSec,
        endSec,
      });
      assert.equal(
        plan.ok === false,
        true,
        `${startSec}-${endSec} should be refused`,
      );
    }
  });

  it("refuses a fractional window", () => {
    const plan = planFixtureRows({
      ownerExists: true,
      sourceDurationSec: 100,
      startSec: 0.5,
      endSec: 60,
    });
    assert.equal(plan.ok === false && plan.code, "INVALID_RANGE");
  });

  it("allows a range that ends exactly at the duration", () => {
    const plan = planFixtureRows({
      ownerExists: true,
      sourceDurationSec: 60,
      startSec: 0,
      endSec: 60,
    });
    assert.equal(plan.ok, true);
  });
});

describe("verifyFixture", () => {
  const good = {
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

  it("accepts a complete, untouched fixture", () => {
    assert.deepEqual(verifyFixture(good), []);
  });

  it("reports every missing row", () => {
    const problems = verifyFixture({
      source: null,
      section: null,
      chunk: null,
    });
    assert.equal(problems.length, 3);
  });

  it("reports a missing section and chunk while the source is present", () => {
    const problems = verifyFixture({ ...good, section: null, chunk: null });
    assert.match(problems.join(" "), /section section-first60 is missing/);
    assert.match(problems.join(" "), /chunk chunk-first60 is missing/);
  });

  it("reports wrong chunk boundaries", () => {
    const problems = verifyFixture({
      ...good,
      chunk: { ...good.chunk, startSec: 0, endSec: 45 },
    });
    assert.match(problems.join(" "), /chunk range is 0-45/);
  });

  it("reports a chunk outside its section", () => {
    const problems = verifyFixture({
      ...good,
      section: { ...good.section, startSec: 10, endSec: 60 },
    });
    assert.match(problems.join(" "), /outside its section/);
  });

  it("reports a chunk that already carries artefacts", () => {
    const problems = verifyFixture({
      ...good,
      chunk: { ...good.chunk, transcriptKey: "chunks/0/transcript.json" },
    });
    assert.match(problems.join(" "), /processing artefacts/);
  });

  it("reports a consumed attempt or a moved status", () => {
    const problems = verifyFixture({
      ...good,
      chunk: { ...good.chunk, attempts: 1, status: "COMPLETED" },
    });
    assert.match(problems.join(" "), /attempts is 1/);
    assert.match(problems.join(" "), /status is COMPLETED/);
  });

  it("reports the wrong owner", () => {
    const problems = verifyFixture({
      ...good,
      source: { ...good.source, userId: "someone-else" },
    });
    assert.match(problems.join(" "), /owner is someone-else/);
  });

  it("reports a deleted source", () => {
    const problems = verifyFixture({
      ...good,
      source: { ...good.source, deletedAt: 1_700_000_000_000 },
    });
    assert.match(problems.join(" "), /marked deleted/);
  });

  it("names the destination key it expects", () => {
    assert.equal(FIXTURE_DESTINATION_KEY, "sources/source-first60/original");
  });
});
