import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { EvalSheetSchema } from "../../src/lib/pipeline/eval.ts";
import { validateReviewedLabels } from "../../src/lib/pipeline/eval-labels.ts";
import {
  buildEvaluationWorkspace,
  formatEvaluationWorkspace,
} from "../../src/lib/pipeline/eval-workspace.ts";

const ROOT = resolve(import.meta.dirname, "../..");

function loadFixtures() {
  const sheet = EvalSheetSchema.parse(
    JSON.parse(readFileSync(resolve(ROOT, "fixtures/sources.json"), "utf8")),
  );
  const labels = validateReviewedLabels(
    JSON.parse(readFileSync(resolve(ROOT, "fixtures/reviewed-labels.json"), "utf8")),
  );
  assert.equal(labels.ok, true);
  assert.ok(labels.file !== null);
  return { sheet, labels: labels.file };
}

test("the repository workspace lists all nine empty items without inventing data", () => {
  const { sheet, labels } = loadFixtures();
  const workspace = buildEvaluationWorkspace(sheet, labels);
  assert.equal(workspace.totalSlots, 9);
  assert.equal(workspace.readySlots, 0);
  assert.equal(workspace.completeSlots, 0);
  assert.equal(workspace.labels.total, 0);
  for (const slot of workspace.slots) {
    assert.equal(slot.sourceUrl, null);
    assert.equal(slot.approved, false);
    assert.equal(slot.complete, false);
    assert.ok(slot.missing.includes("source URL"));
    assert.ok(slot.missing.includes("rights note"));
    assert.ok(slot.missing.includes("candidate labels"));
    assert.match(slot.nextAction, /URL/);
  }
  const text = formatEvaluationWorkspace(workspace);
  assert.match(text, /Evaluation workspace: 9 slot/);
  assert.match(text, /Slot 9 — long-stream/);
});

test("a completed slot reports acceptance, rejection reasons and timeline fields", () => {
  const { sheet } = loadFixtures();
  const first = sheet.slots[0]!;
  sheet.slots[0] = {
    ...first,
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    approved: true,
    rightsNote: "Creator-approved public episode.",
    reviewedHighlights: [
      { id: "h1", title: "Clear story", startSec: 60, endSec: 100 },
    ],
    reviewedBy: "operator",
    reviewedAt: "2026-12-24T00:00:00Z",
    reviewNotes: "Checked start and end.",
  };
  const labels = validateReviewedLabels({
    kind: "real-reviewed-labels",
    labels: [
      {
        id: "l1",
        sourceRef: "slot:1",
        candidateId: "cand-1",
        label: "accepted",
        reason: "Self-contained and clear.",
        category: "podcast",
        candidateStartSec: 60,
        candidateEndSec: 95,
        reviewedBy: "operator",
        reviewedAt: "2026-12-24T00:00:00Z",
      },
      {
        id: "l2",
        sourceRef: "slot:1",
        candidateId: "cand-2",
        label: "rejected",
        reason: "Starts mid-story.",
        rejectionReason: "missing-context",
        category: "podcast",
        reviewedBy: "operator",
        reviewedAt: "2026-12-24T00:00:00Z",
      },
    ],
  });
  assert.equal(labels.ok, true);
  assert.ok(labels.file !== null);
  const workspace = buildEvaluationWorkspace(sheet, labels.file);
  const slot = workspace.slots[0]!;
  assert.equal(slot.complete, true);
  assert.equal(slot.timeline.highlightCount, 1);
  assert.equal(slot.labels.accepted, 1);
  assert.equal(slot.labels.rejected, 1);
  assert.equal(slot.labels.byRejectionReason["missing-context"], 1);
  assert.equal(workspace.completeSlots, 1);
  assert.equal(workspace.readySlots, 1);
});
