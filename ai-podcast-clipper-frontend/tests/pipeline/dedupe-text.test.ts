/**
 * De-duplication across a chunk boundary.
 *
 * The 30 s overlap means the same moment is proposed twice, and the two
 * proposals never agree exactly: the timestamps differ and the model punctuates
 * its excerpt differently. These tests pin the three rules — overlap, near
 * identical text close in time, and one sentence split across the seam — and
 * the cases that must *not* merge.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dedupeCandidates,
  normaliseCandidateText,
  textSimilarity,
} from "../../src/lib/pipeline/dedupe.ts";

const QUOTE =
  "nobody pays for the first one so we had to prove it could work twice";

describe("text similarity", () => {
  it("ignores case and punctuation", () => {
    assert.equal(
      textSimilarity("World, we said.", "world we said"),
      1,
    );
  });

  it("scores containment highly when one side quotes less", () => {
    const full = "so we had to prove it could work twice, and it did";
    const half = "prove it could work twice";
    assert.ok(textSimilarity(full, half) > 0.9);
  });

  it("is zero for unrelated wording", () => {
    assert.equal(
      textSimilarity("the pricing model changed", "so anyway back to cars"),
      0,
    );
  });

  it("normalises to letters, digits and spaces only", () => {
    assert.equal(
      normaliseCandidateText("  It's  2x, really! "),
      "it s 2x really",
    );
  });
});

describe("dedupeCandidates across chunks", () => {
  it("merges one sentence quoted twice across a seam into one window", () => {
    // Chunk A ends at 600; chunk B starts at 570. Both sees the same sentence
    // and quote overlapping halves of it, so the windows abut rather than
    // overlap — but the words agree.
    const result = dedupeCandidates(
      [
        {
          id: "a",
          startSec: 585,
          endSec: 601,
          score: 0.8,
          text: "nobody pays for the first one so we had to prove it",
        },
        {
          id: "b",
          startSec: 601.5,
          endSec: 618,
          score: 0.7,
          text: "so we had to prove it could work twice",
        },
      ],
      { maxMergedDurationSec: 45 },
    );

    assert.equal(result.kept.length, 1);
    assert.deepEqual(
      { startSec: result.kept[0]!.startSec, endSec: result.kept[0]!.endSec },
      { startSec: 585, endSec: 618 },
      "the union covers both halves",
    );
    assert.equal(result.merged[0]?.reason, "seam");
  });

  it("refuses a seam union that would exceed the clip maximum", () => {
    const result = dedupeCandidates(
      [
        { id: "a", startSec: 0, endSec: 30, score: 0.8, text: QUOTE },
        { id: "b", startSec: 30.5, endSec: 60, score: 0.7, text: QUOTE },
      ],
      { maxMergedDurationSec: 45 },
    );
    assert.equal(result.kept.length, 2, "a 60 s union is not a legal clip");
  });

  it("merges near-identical text with slightly different timestamps", () => {
    const result = dedupeCandidates(
      [
        {
          id: "a",
          startSec: 100,
          endSec: 130,
          score: 0.8,
          text: "Nobody pays for the first one, so we had to prove it.",
        },
        {
          id: "b",
          startSec: 103.4,
          endSec: 132,
          score: 0.6,
          text: "nobody pays for the first one so we had to prove it",
        },
      ],
      { maxMergedDurationSec: 45 },
    );
    assert.equal(result.kept.length, 1);
    assert.equal(result.merged[0]?.reason, "overlap");
  });

  it("merges a candidate proposed inside the overlap by both chunks", () => {
    const result = dedupeCandidates(
      [
        { id: "a", startSec: 575, endSec: 600, score: 0.5, text: QUOTE },
        { id: "b", startSec: 577, endSec: 601, score: 0.9, text: QUOTE },
      ],
      { maxMergedDurationSec: 45 },
    );
    assert.equal(result.kept.length, 1);
    assert.equal(result.kept[0]?.id, "b", "the higher score wins");
    assert.equal(result.merged[0]?.reason, "overlap");
  });

  it("keeps two distinct moments that share wording far apart in time", () => {
    const result = dedupeCandidates(
      [
        { id: "early", startSec: 30, endSec: 60, score: 0.8, text: QUOTE },
        { id: "late", startSec: 2_400, endSec: 2_430, score: 0.7, text: QUOTE },
      ],
      { maxMergedDurationSec: 45 },
    );
    assert.equal(result.kept.length, 2);
    assert.deepEqual(result.merged, []);
  });

  it("keeps two different moments in the same chunk that overlap only slightly", () => {
    // 10 s of a 30 s window: under the merge threshold, different words.
    const result = dedupeCandidates(
      [
        {
          id: "a",
          startSec: 100,
          endSec: 130,
          score: 0.8,
          text: "the pricing model changed and nobody noticed",
        },
        {
          id: "b",
          startSec: 120,
          endSec: 150,
          score: 0.7,
          text: "then we talked about hiring for twenty minutes",
        },
      ],
      { maxMergedDurationSec: 45 },
    );
    assert.equal(result.kept.length, 2);
  });

  it("merges the same quotation proposed twice a few seconds apart", () => {
    // Identical words, 10 s apart, half overlapping: one moment described twice.
    const result = dedupeCandidates(
      [
        { id: "a", startSec: 100, endSec: 120, score: 0.9, text: QUOTE },
        { id: "b", startSec: 110, endSec: 130, score: 0.5, text: QUOTE },
      ],
      { maxMergedDurationSec: 45 },
    );
    assert.equal(result.kept.length, 1);
    assert.equal(result.merged[0]?.reason, "text");
  });

  it("still merges on time when no text is supplied", () => {
    const result = dedupeCandidates([
      { id: "a", startSec: 0, endSec: 40, score: 0.9 },
      { id: "b", startSec: 10, endSec: 50, score: 0.4 },
    ]);
    assert.equal(result.kept.length, 1);
    assert.equal(result.merged[0]?.reason, "overlap");
  });

  it("records the union it applied so the audit trail matches the row", () => {
    const result = dedupeCandidates(
      [
        {
          id: "a",
          startSec: 585,
          endSec: 600,
          score: 0.8,
          text: "nobody pays for the first one so we had to",
        },
        {
          id: "b",
          startSec: 601,
          endSec: 615,
          score: 0.7,
          text: "so we had to prove it could work twice",
        },
      ],
      { maxMergedDurationSec: 45 },
    );
    const survivor = result.kept[0]!;
    assert.deepEqual(result.merged[0]?.union, {
      startSec: survivor.startSec,
      endSec: survivor.endSec,
    });
  });
});
