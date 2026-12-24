import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  REVIEWED_LABELS_KIND,
  exportReviewedLabels,
  importReviewedLabels,
  summariseReviewedLabels,
  validateReviewedLabels,
} from "../../src/lib/pipeline/eval-labels.ts";
import type { ReviewedLabel } from "../../src/lib/pipeline/eval-labels.ts";

const ROOT = resolve(import.meta.dirname, "../..");

function label(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "label-1",
    sourceRef: "slot:1",
    candidateId: "candidate-1",
    label: "accepted",
    reason: "Self-contained and clear.",
    category: "podcast",
    reviewedBy: "operator",
    reviewedAt: "2026-12-19T00:00:00Z",
    ...overrides,
  };
}

function file(labels: Record<string, unknown>[]) {
  return { kind: REVIEWED_LABELS_KIND, labels };
}

test("the repository reviewed-labels template is valid and empty", () => {
  const raw = JSON.parse(
    readFileSync(resolve(ROOT, "fixtures/reviewed-labels.json"), "utf8"),
  ) as unknown;
  const verdict = validateReviewedLabels(raw);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.file?.labels.length, 0);
  const summary = summariseReviewedLabels(verdict.file?.labels ?? []);
  assert.equal(summary.total, 0);
  assert.equal(summary.acceptanceRate, null);
});

test("synthetic fixtures are refused as real reviewed labels", () => {
  const synthetic = JSON.parse(
    readFileSync(resolve(ROOT, "tests/fixtures/eval-synthetic.json"), "utf8"),
  ) as unknown;
  const verdict = validateReviewedLabels(synthetic);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.problems[0]?.code, "SYNTHETIC_NOT_ALLOWED");

  const marked = validateReviewedLabels({
    kind: REVIEWED_LABELS_KIND,
    synthetic: true,
    labels: [],
  });
  assert.equal(marked.ok, false);
  assert.equal(marked.problems[0]?.code, "SYNTHETIC_NOT_ALLOWED");
});

test("a file with the wrong kind is refused", () => {
  const verdict = validateReviewedLabels({ kind: "eval-sheet", labels: [] });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.problems[0]?.code, "INVALID_KIND");
});

test("missing reason, invalid label and missing provenance are reported by code", () => {
  const verdict = validateReviewedLabels(
    file([
      label({ id: "a", reason: "" }),
      label({ id: "b", candidateId: "c2", label: "maybe" }),
      label({ id: "c", candidateId: "c3", reviewedBy: "" }),
      label({ id: "d", candidateId: "c4", reviewedAt: "not-a-date" }),
    ]),
  );
  assert.equal(verdict.ok, false);
  const codes = verdict.problems.map((problem) => problem.code);
  assert.ok(codes.includes("MISSING_REASON"));
  assert.ok(codes.includes("INVALID_LABEL"));
  assert.ok(codes.includes("MISSING_PROVENANCE"));
  assert.ok(codes.includes("INVALID_DATE"));
});

test("an unknown category is refused and a known category is accepted", () => {
  const invalid = validateReviewedLabels(
    file([label({ id: "bad-cat", candidateId: "c1", category: "talk-show" })]),
  );
  assert.equal(invalid.ok, false);
  assert.ok(invalid.problems.some((problem) => problem.code === "INVALID_CATEGORY"));

  const valid = validateReviewedLabels(
    file([label({ id: "good-cat", candidateId: "c2", category: "long-stream" })]),
  );
  assert.equal(valid.ok, true);
});

test("structured rejection reasons and timeline fields are validated", () => {
  const valid = validateReviewedLabels(
    file([
      label({
        id: "rej",
        candidateId: "c1",
        label: "rejected",
        rejectionReason: "missing-context",
        candidateStartSec: 40,
        candidateEndSec: 70,
      }),
    ]),
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.file?.labels[0]?.rejectionReason, "missing-context");
  assert.equal(valid.file?.labels[0]?.candidateStartSec, 40);

  const badReason = validateReviewedLabels(
    file([label({ id: "bad", candidateId: "c2", label: "rejected", rejectionReason: "boring" })]),
  );
  assert.equal(badReason.ok, false);
  assert.ok(
    badReason.problems.some((problem) => problem.code === "INVALID_REJECTION_REASON"),
  );

  const badTimeline = validateReviewedLabels(
    file([label({ id: "timeline", candidateId: "c3", candidateStartSec: 90, candidateEndSec: 30 })]),
  );
  assert.equal(badTimeline.ok, false);
  assert.ok(badTimeline.problems.some((problem) => problem.code === "INVALID_TIMELINE"));
});

test("duplicate ids and duplicate (sourceRef, candidateId) labels are refused", () => {
  const duplicateId = validateReviewedLabels(
    file([
      label({ id: "same", candidateId: "c1" }),
      label({ id: "same", candidateId: "c2" }),
    ]),
  );
  assert.equal(duplicateId.ok, false);
  assert.ok(duplicateId.problems.some((problem) => problem.code === "DUPLICATE_ID"));

  const duplicateCandidate = validateReviewedLabels(
    file([
      label({ id: "a", sourceRef: "slot:1", candidateId: "c1" }),
      label({
        id: "b",
        sourceRef: "slot:1",
        candidateId: "c1",
        label: "rejected",
      }),
    ]),
  );
  assert.equal(duplicateCandidate.ok, false);
  assert.ok(
    duplicateCandidate.problems.some(
      (problem) => problem.code === "DUPLICATE_CANDIDATE",
    ),
  );
});

test("summary separates accepted and rejected labels and never invents a rate", () => {
  const summary = summariseReviewedLabels([
    {
      id: "a",
      sourceRef: "slot:1",
      candidateId: "c1",
      label: "accepted",
      reason: "Good",
      category: "podcast",
      reviewedBy: "operator",
      reviewedAt: "2026-12-19T00:00:00Z",
    },
    {
      id: "b",
      sourceRef: "slot:1",
      candidateId: "c2",
      label: "rejected",
      reason: "Weak setup",
      category: "podcast",
      reviewedBy: "operator",
      reviewedAt: "2026-12-19T00:00:00Z",
    },
    {
      id: "c",
      sourceRef: "slot:2",
      candidateId: "c3",
      label: "accepted",
      reason: "Clear highlight",
      category: "interview",
      reviewedBy: "operator",
      reviewedAt: "2026-12-19T00:00:00Z",
    },
  ]);
  assert.equal(summary.total, 3);
  assert.equal(summary.accepted, 2);
  assert.equal(summary.rejected, 1);
  assert.equal(summary.acceptanceRate, 2 / 3);
  assert.equal(summary.provenanceComplete, true);
  assert.equal(summary.byCategory.length, 2);
  assert.equal(
    summary.byCategory.find((entry) => entry.category === "podcast")?.accepted,
    1,
  );
});

test("export is deterministic and round-trips through validation", () => {
  const parsed = validateReviewedLabels(
    file([label({ sourceRef: " slot:1 ", candidateId: " c1 " })]),
  );
  assert.equal(parsed.ok, true);
  const exported = exportReviewedLabels(parsed.file!);
  assert.equal(exported.endsWith("\n"), true);
  const roundTrip = validateReviewedLabels(JSON.parse(exported) as unknown);
  assert.equal(roundTrip.ok, true);
  assert.equal(roundTrip.file?.labels[0]?.sourceRef, "slot:1");
  assert.equal(roundTrip.file?.labels[0]?.candidateId, "c1");
  assert.equal(exportReviewedLabels(roundTrip.file!), exported);
});

test("import merges valid labels and refuses duplicates without partial writes", () => {
  const existing = file([label({ id: "a", candidateId: "c1" })]);
  const incoming = file([label({ id: "b", candidateId: "c2", label: "rejected" })]);
  const merged = importReviewedLabels(existing, incoming);
  assert.equal(merged.ok, true);
  if (merged.ok) {
    assert.equal(merged.added, 1);
    assert.equal(merged.mergedCount, 2);
    assert.equal(merged.file.labels.length, 2);
  }

  const duplicate = importReviewedLabels(
    existing,
    file([label({ id: "c", candidateId: "c1", label: "rejected" })]),
  );
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) {
    assert.ok(
      duplicate.problems.some((problem) => problem.code === "DUPLICATE_CANDIDATE"),
    );
  }

  const synthetic = importReviewedLabels(existing, {
    synthetic: true,
    labels: [],
  });
  assert.equal(synthetic.ok, false);
});

test("the summary type marks synthetic data as excluded", () => {
  const labels: ReviewedLabel[] = [];
  const summary = summariseReviewedLabels(labels);
  assert.equal(summary.syntheticExcluded, true);
});
