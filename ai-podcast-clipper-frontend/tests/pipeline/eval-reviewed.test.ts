/**
 * Reviewed-label metrics (T-030).
 *
 * SYNTHETIC FIXTURES ONLY: the numbers here prove the matching maths, not the
 * quality of any model or content. Real evaluation needs the eight operator
 * URLs and human labels.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  EvalSlotSchema,
  evaluateReviewedCandidates,
  evaluateSourceAcceptance,
  summariseReviewedByCategory,
  validateEvalSheet,
} from "../../src/lib/pipeline/eval.ts";
import type {
  EvalCandidateFacts,
  ReviewedEvaluation,
  ReviewedHighlight,
} from "../../src/lib/pipeline/eval.ts";

const fixturePath = path.join(
  import.meta.dirname,
  "..",
  "fixtures",
  "eval-synthetic.json",
);
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  synthetic: boolean;
  slot: unknown;
  candidates: EvalCandidateFacts[];
};

const labels = EvalSlotSchema.parse(fixture.slot).reviewedHighlights ?? [];

describe("reviewed highlight schema", () => {
  it("declares the fixture as synthetic", () => {
    assert.equal(fixture.synthetic, true);
  });

  it("rejects an inverted reviewed highlight and overlapping labels", () => {
    const verdict = validateEvalSheet({
      approvedByOperator: false,
      slots: [
        {
          id: 1,
          category: "podcast",
          targetDurationSec: [600, 1200],
          platform: "upload",
          url: null,
          approved: false,
          reviewedHighlights: [
            { id: "a", title: "A", startSec: 100, endSec: 90 },
            { id: "b", title: "B", startSec: 50, endSec: 70 },
            { id: "c", title: "C", startSec: 60, endSec: 80 },
          ],
        },
      ],
    });
    const codes = verdict.problems.map((problem) => problem.code);
    assert.ok(codes.includes("BAD_REVIEWED_HIGHLIGHT"));
    assert.ok(codes.includes("OVERLAPPING_REVIEWED_HIGHLIGHTS"));
  });

  it("rejects duplicate reviewed highlight ids and duplicate approved URLs", () => {
    const verdict = validateEvalSheet({
      approvedByOperator: true,
      slots: [
        {
          id: 1,
          category: "podcast",
          targetDurationSec: [600, 1200],
          platform: "youtube",
          url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          approved: true,
          rightsNote: "operator-owned recording",
          reviewedBy: "operator",
          reviewedAt: "2026-12-16T00:00:00Z",
          reviewedHighlights: [
            { id: "h1", title: "A", startSec: 10, endSec: 20 },
            { id: "h1", title: "B", startSec: 30, endSec: 40 },
          ],
        },
        {
          id: 2,
          category: "interview",
          targetDurationSec: [600, 1200],
          platform: "youtube",
          url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          approved: true,
          rightsNote: "operator-owned recording",
        },
      ],
    });
    const codes = verdict.problems.map((problem) => problem.code);
    assert.ok(codes.includes("DUPLICATE_HIGHLIGHT_ID"));
    assert.ok(codes.includes("DUPLICATE_URL"));
  });

  it("accepts optional label provenance and rejects an invalid reviewedAt", () => {
    const parsed = EvalSlotSchema.parse({
      id: 1,
      category: "podcast",
      targetDurationSec: [600, 1200],
      platform: "upload",
      url: null,
      approved: false,
      reviewedBy: "operator",
      reviewedAt: "2026-12-16T00:00:00Z",
      reviewNotes: "checked against the source timeline",
    });
    assert.equal(parsed.reviewedBy, "operator");
    assert.equal(
      EvalSlotSchema.safeParse({
        id: 1,
        category: "podcast",
        targetDurationSec: [600, 1200],
        platform: "upload",
        url: null,
        approved: false,
        reviewedAt: "not-a-date",
      }).success,
      false,
    );
  });
});

describe("evaluateReviewedCandidates (synthetic)", () => {
  it("matches labels by acceptable ranges and overlap, ignoring invalid output", () => {
    const result = evaluateReviewedCandidates({
      candidates: fixture.candidates,
      reviewedHighlights: labels,
    });
    assert.equal(result.labelled, true);
    // "bad" is invalid output and never joins the usable set.
    assert.deepEqual(result.invalidOutputs, [
      { id: "bad", reason: "endSec is not after startSec" },
    ]);
    assert.equal(result.candidateCount, 4);
    assert.equal(result.matched.length, 2);
    assert.equal(result.recall, 1);
    // 2 matched of 4 usable candidates.
    assert.equal(result.precision, 0.5);
    // c2 and c3 overlap almost completely.
    assert.equal(result.duplicates.length, 1);
    assert.deepEqual(
      result.duplicates[0] && [result.duplicates[0].a, result.duplicates[0].b],
      ["c2", "c3"],
    );
    // c4 is rejected by the human but still proposed, so it is a false positive.
    assert.deepEqual(result.falsePositiveIds, ["c3", "c4"]);
  });

  it("records where each matched highlight ranks by score", () => {
    const result = evaluateReviewedCandidates({
      candidates: fixture.candidates,
      reviewedHighlights: labels,
    });
    const byLabel = Object.fromEntries(
      result.ranking.map((entry) => [entry.labelId, entry]),
    );
    // c1 has the highest score; c2 is second because c3 is used only as a
    // duplicate/false positive and does not match h1 first.
    assert.equal(byLabel.h1?.candidateId, "c2");
    assert.equal(byLabel.h1?.rank, 2);
    assert.equal(byLabel.h2?.candidateId, "c1");
    assert.equal(byLabel.h2?.rank, 1);
  });

  it("reports no quality score when no labels exist", () => {
    const result = evaluateReviewedCandidates({
      candidates: fixture.candidates,
      reviewedHighlights: [],
    });
    assert.equal(result.labelled, false);
    assert.equal(result.recall, null);
    assert.equal(result.precision, null);
  });

  it("reports missed labels instead of rounding recall up", () => {
    const result = evaluateReviewedCandidates({
      candidates: [fixture.candidates[0]!],
      reviewedHighlights: labels,
    });
    assert.equal(result.matched.length, 1);
    assert.equal(result.missed.length, 1);
    assert.equal(result.missed[0]?.labelId, "h1");
    assert.equal(result.recall, 0.5);
  });
});

describe("reviewed acceptance and category summary (synthetic)", () => {
  it("fails acceptance when a candidate is invalid model output", () => {
    const result = evaluateSourceAcceptance({
      label: "synthetic",
      sourceId: "synthetic-source",
      durationSec: 600,
      status: "REVIEW",
      spentUsd: 0,
      chunks: [{ id: "chunk-1", status: "COMPLETED", attempts: 1 }],
      candidates: fixture.candidates.filter((c) => c.id !== "c4"),
      reviewedHighlights: labels,
      category: "synthetic-control",
    });
    assert.equal(result.verdict, "fail");
    assert.match(result.failures.join(" "), /invalid model output/);
    assert.notEqual(result.reviewed, null);
  });

  it("groups averages by category and keeps unlabelled sources separate", () => {
    const labelled: ReviewedEvaluation = evaluateReviewedCandidates({
      candidates: fixture.candidates,
      reviewedHighlights: labels,
    });
    const unlabelled = evaluateReviewedCandidates({ candidates: [] });
    const summary = summariseReviewedByCategory([
      { category: "podcast", reviewed: labelled },
      { category: "podcast", reviewed: unlabelled },
      { category: "twitch", reviewed: unlabelled },
    ]);
    assert.equal(summary.length, 2);
    const podcast = summary.find((entry) => entry.category === "podcast")!;
    assert.equal(podcast.labelledSources, 1);
    assert.equal(podcast.unlabelledSources, 1);
    assert.equal(podcast.recall, 1);
    assert.equal(podcast.duplicates, 1);
    const twitch = summary.find((entry) => entry.category === "twitch")!;
    assert.equal(twitch.recall, null);
  });
});
