import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_SOURCE_DURATION_SEC,
  buildLayout,
  formatClock,
  formatRangeLabel,
  normaliseSectionSec,
  sourceDurationProblem,
  toChunkLocal,
  toGlobal,
} from "../../src/lib/pipeline/layout.ts";

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
}

test("short source produces a single chunk and section", () => {
  const layout = buildLayout({ durationSec: 90 });
  assert.equal(layout.sections.length, 1);
  assert.equal(layout.chunks.length, 1);

  const chunk = must(layout.chunks[0], "chunk 0");
  assert.equal(chunk.index, 0);
  assert.equal(chunk.startSec, 0);
  assert.equal(chunk.endSec, 90);
  assert.equal(chunk.hasLeadingOverlap, false);
  assert.equal(chunk.hasTrailingOverlap, false);
});

test("20 minute source becomes two chunks with 30 s overlap", () => {
  const layout = buildLayout({ durationSec: 1_200 });
  assert.equal(layout.chunks.length, 2);
  assert.equal(layout.sections.length, 1);

  const first = must(layout.chunks[0], "chunk 0");
  const second = must(layout.chunks[1], "chunk 1");

  assert.equal(first.startSec, 0);
  assert.equal(first.endSec, 630);
  assert.equal(first.hasTrailingOverlap, true);

  assert.equal(second.startSec, 570);
  assert.equal(second.endSec, 1_200);
  assert.equal(second.hasLeadingOverlap, true);
  assert.equal(second.hasTrailingOverlap, false);
});

test("two hour source is one section of twelve chunks", () => {
  const layout = buildLayout({ durationSec: 7_200 });
  assert.equal(layout.sections.length, 1);
  assert.equal(layout.chunks.length, 12);
});

test("seven hour source is four sections and forty two chunks", () => {
  const layout = buildLayout({ durationSec: 25_200 });
  assert.equal(layout.sections.length, 4);
  assert.equal(layout.chunks.length, 42);
  assert.equal(layout.sectionSec, 7_200);

  const lastSection = must(layout.sections[3], "section 3");
  assert.equal(lastSection.startSec, 21_600);
  assert.equal(lastSection.endSec, 25_200);

  const lastChunk = must(layout.chunks[41], "chunk 41");
  assert.equal(lastChunk.endSec, 25_200);
});

test("chunks cover the source with no gaps", () => {
  for (const duration of [90, 1_200, 7_200, 25_200, 3_601]) {
    const layout = buildLayout({ durationSec: duration });
    for (let i = 0; i < layout.chunks.length - 1; i += 1) {
      const current = must(layout.chunks[i], `chunk ${i}`);
      const next = must(layout.chunks[i + 1], `chunk ${i + 1}`);
      assert.ok(
        current.endSec >= next.startSec,
        `gap between chunk ${i} and ${i + 1} for duration ${duration}`,
      );
      assert.ok(next.startSec > current.startSec, "chunks must advance");
    }
    const first = must(layout.chunks[0], "first chunk");
    const last = must(layout.chunks.at(-1), "last chunk");
    assert.equal(first.startSec, 0);
    assert.equal(last.endSec, duration);
  }
});

test("every chunk maps to exactly one existing section", () => {
  const layout = buildLayout({ durationSec: 25_200 });
  let previous = 0;
  for (const chunk of layout.chunks) {
    assert.ok(chunk.sectionIndex >= 0);
    assert.ok(chunk.sectionIndex < layout.sections.length);
    assert.ok(
      chunk.sectionIndex >= previous,
      "section index must not move backwards",
    );
    previous = chunk.sectionIndex;
  }
});

test("sections align to chunk boundaries when sectionSec is not a multiple", () => {
  assert.equal(normaliseSectionSec(5_400, 600), 5_400);
  assert.equal(normaliseSectionSec(7_000, 600), 7_200);
  assert.equal(normaliseSectionSec(100, 600), 600);

  const layout = buildLayout({ durationSec: 7_200, sectionSec: 7_000 });
  assert.equal(layout.sectionSec, 7_200);
  assert.equal(layout.chunks.length, 12);
});

test("invalid layouts are rejected rather than silently coerced", () => {
  assert.throws(() => buildLayout({ durationSec: 0 }), RangeError);
  assert.throws(() => buildLayout({ durationSec: -5 }), RangeError);
  assert.throws(
    () => buildLayout({ durationSec: 600, chunkSec: 600, overlapSec: 300 }),
    RangeError,
  );
  assert.throws(
    () => buildLayout({ durationSec: 600, sectionSec: 0 }),
    RangeError,
  );
});

test("global and chunk-local timestamps round trip", () => {
  const layout = buildLayout({ durationSec: 1_200 });
  const second = must(layout.chunks[1], "chunk 1");

  assert.equal(toChunkLocal(second, 600), 30);
  assert.equal(toGlobal(second, 30), 600);

  assert.throws(() => toChunkLocal(second, 10), RangeError);
  assert.throws(() => toGlobal(second, 1_000), RangeError);
});

test("clock formatting is stable", () => {
  assert.equal(formatClock(0), "0:00");
  assert.equal(formatClock(65), "1:05");
  assert.equal(formatClock(3_661), "1:01:01");
  assert.equal(formatClock(-5), "0:00");
  assert.equal(
    formatRangeLabel({ startSec: 3_600, endSec: 7_200 }),
    "1:00:00–2:00:00",
  );
});

/* ------------------------------------------------ seven hour source ceiling */

test("the ceiling is exactly seven hours", () => {
  assert.equal(MAX_SOURCE_DURATION_SEC, 25_200);
});

test("a source at the ceiling is accepted", () => {
  assert.equal(sourceDurationProblem(MAX_SOURCE_DURATION_SEC), null);
  assert.equal(sourceDurationProblem(7_200), null);
  assert.equal(sourceDurationProblem(60), null);
});

test("a source one second past the ceiling is refused with the limit named", () => {
  const problem = sourceDurationProblem(MAX_SOURCE_DURATION_SEC + 1);
  assert.notEqual(problem, null);
  assert.match(problem ?? "", /7:00:00/);
  assert.match(problem ?? "", /7 hours/);
});

test("an unmeasured or impossible duration is refused", () => {
  assert.match(sourceDurationProblem(null) ?? "", /no measured duration/);
  assert.match(sourceDurationProblem(undefined) ?? "", /no measured duration/);
  assert.match(sourceDurationProblem(Number.NaN) ?? "", /finite/);
  assert.match(sourceDurationProblem(Number.POSITIVE_INFINITY) ?? "", /finite/);
  assert.match(sourceDurationProblem(0) ?? "", /zero duration/);
  assert.match(sourceDurationProblem(-10) ?? "", /zero duration/);
});
