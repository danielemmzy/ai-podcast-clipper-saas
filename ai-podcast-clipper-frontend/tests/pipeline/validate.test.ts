import test from "node:test";
import assert from "node:assert/strict";

import type { TimedWord } from "../../src/lib/pipeline/types.ts";
import {
  snapEndToWord,
  snapStartToWord,
  splitCaptionChunks,
  validateCandidate,
} from "../../src/lib/pipeline/validate.ts";

/** 60 words, one per second, ending 0.1 s before the next one starts. */
function words(count = 60): TimedWord[] {
  return Array.from({ length: count }, (_, i) => ({
    start: i,
    end: i + 0.9,
    word: `word${i}`,
  }));
}

const BASE = {
  durationSec: 120,
  minClipSec: 20,
  maxClipSec: 45,
  words: words(120),
};

test("a 7.5 s clip is rejected — the bug that shipped", () => {
  const result = validateCandidate({ startSec: 0, endSec: 7.5 }, BASE);
  assert.equal(result.ok, false);
  assert.equal(result.candidate, null);
  assert.equal(result.issues[0]?.code, "too-short");
});

test("a 46 s clip is trimmed into the 45 s window on a word boundary", () => {
  const result = validateCandidate({ startSec: 0, endSec: 46 }, BASE);
  assert.equal(result.ok, true);
  const candidate = result.candidate;
  assert.ok(candidate);
  assert.equal(candidate.trimmed, true);
  assert.ok(candidate.durationSec <= 45);
  assert.ok(candidate.durationSec > 44);
});

test("negative and over-long timestamps are clamped to the source", () => {
  const negative = validateCandidate({ startSec: -5, endSec: 30 }, BASE);
  assert.equal(negative.ok, true);
  assert.equal(negative.candidate?.startSec, 0);

  const overrun = validateCandidate(
    { startSec: 10, endSec: 999 },
    { ...BASE, durationSec: 60, words: words(60) },
  );
  assert.equal(overrun.ok, true);
  assert.ok((overrun.candidate?.endSec ?? 0) <= 60);
});

test("a start inside a word snaps back to the word start", () => {
  const result = validateCandidate({ startSec: 2.4, endSec: 30 }, BASE);
  assert.equal(result.ok, true);
  assert.equal(result.candidate?.snappedStart, true);
  assert.equal(result.candidate?.startSec, 2);
});

test("an end inside a word snaps forward to the word end", () => {
  const result = validateCandidate({ startSec: 0, endSec: 30.4 }, BASE);
  assert.equal(result.ok, true);
  assert.equal(result.candidate?.snappedEnd, true);
  assert.equal(result.candidate?.endSec, 30.9);
});

test("inverted timestamps are rejected", () => {
  const result = validateCandidate({ startSec: 30, endSec: 30 }, BASE);
  assert.equal(result.ok, false);
  assert.equal(result.issues[0]?.code, "invalid-order");
});

test("a short source relaxes the minimum instead of always failing", () => {
  const result = validateCandidate(
    { startSec: 0, endSec: 15 },
    {
      durationSec: 15,
      minClipSec: 20,
      maxClipSec: 45,
      words: words(15),
    },
  );
  assert.equal(result.ok, true);
  assert.ok((result.candidate?.durationSec ?? 0) > 14);
});

test("non-finite timestamps are rejected, not coerced", () => {
  const nanStart = validateCandidate(
    { startSec: Number.NaN, endSec: 30 },
    BASE,
  );
  assert.equal(nanStart.ok, false);
  assert.equal(nanStart.issues[0]?.code, "not-finite");

  const infiniteEnd = validateCandidate(
    { startSec: 0, endSec: Number.POSITIVE_INFINITY },
    BASE,
  );
  assert.equal(infiniteEnd.ok, false);
  assert.equal(infiniteEnd.issues[0]?.code, "not-finite");
});

test("validation works without word timings", () => {
  const result = validateCandidate(
    { startSec: 0, endSec: 30 },
    { durationSec: 120, minClipSec: 20, maxClipSec: 45 },
  );
  assert.equal(result.ok, true);
  assert.equal(result.candidate?.snappedStart, false);

  const short = validateCandidate(
    { startSec: 0, endSec: 7.5 },
    { durationSec: 120, minClipSec: 20, maxClipSec: 45 },
  );
  assert.equal(short.ok, false);
});

test("an invalid duration contract is a programming error, not a data error", () => {
  assert.throws(
    () => validateCandidate({ startSec: 0, endSec: 30 }, { ...BASE, minClipSec: 0 }),
    RangeError,
  );
  assert.throws(
    () =>
      validateCandidate(
        { startSec: 0, endSec: 30 },
        { ...BASE, minClipSec: 45, maxClipSec: 20 },
      ),
    RangeError,
  );
});

test("snapping helpers report whether they moved a boundary", () => {
  const list = words(10);
  assert.deepEqual(snapStartToWord(list, 3), { value: 3, snapped: false });
  assert.deepEqual(snapStartToWord(list, 3.5), { value: 3, snapped: true });
  assert.deepEqual(snapEndToWord(list, 3.5), { value: 3.9, snapped: true });
});

test("captions split at five words", () => {
  const twelve = words(12);
  const chunks = splitCaptionChunks(twelve, 5);
  assert.equal(chunks.length, 3);
  assert.deepEqual(
    chunks.map((chunk) => chunk.wordCount),
    [5, 5, 2],
  );
  assert.equal(chunks[0]?.text, "word0 word1 word2 word3 word4");
  for (const chunk of chunks) {
    assert.ok(chunk.wordCount <= 5);
    assert.ok(chunk.endSec > chunk.startSec);
  }
});

test("captions break early at a sentence end", () => {
  const list: TimedWord[] = [
    { start: 0, end: 0.5, word: "He" },
    { start: 0.5, end: 1, word: "left." },
    { start: 1, end: 1.5, word: "She" },
    { start: 1.5, end: 2, word: "stayed" },
  ];
  const chunks = splitCaptionChunks(list, 5);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]?.text, "He left.");
  assert.equal(chunks[1]?.text, "She stayed");
});

test("caption splitting rejects a zero word limit", () => {
  assert.throws(() => splitCaptionChunks(words(3), 0), RangeError);
  assert.throws(() => splitCaptionChunks(words(3), 1.5), RangeError);
});
