/**
 * Operator view of the nine-slot evaluation workspace.
 *
 * Pure: combines the slot sheet (`fixtures/sources.json`) with the real
 * reviewed labels (`fixtures/reviewed-labels.json`) into one checklist. It
 * never invents labels, scores or URLs; a missing item is reported as work for
 * the human reviewer.
 */

import type { EvalSheet } from "./eval.ts";
import type {
  ReviewedLabel,
  ReviewedLabelsFile,
  ReviewedRejectionReason,
} from "./eval-labels.ts";

export interface WorkspaceTimeline {
  highlightCount: number;
  reviewedBy: string | null;
  reviewedAt: string | null;
  notes: string | null;
}

export interface WorkspaceLabelCounts {
  total: number;
  accepted: number;
  rejected: number;
  byRejectionReason: Partial<Record<ReviewedRejectionReason, number>>;
}

export interface WorkspaceSlotStatus {
  id: number;
  category: string;
  platform: string;
  targetDurationSec: [number, number];
  sourceUrl: string | null;
  approved: boolean;
  rightsNote: string | null;
  timeline: WorkspaceTimeline;
  labels: WorkspaceLabelCounts;
  complete: boolean;
  missing: string[];
  nextAction: string;
}

export interface EvaluationWorkspace {
  totalSlots: number;
  completeSlots: number;
  readySlots: number;
  labels: WorkspaceLabelCounts;
  slots: WorkspaceSlotStatus[];
  commands: {
    validateLabels: string;
    importLabels: string;
    report: string;
  };
}

function slotRefsFor(slotId: number, category: string): Set<string> {
  return new Set([`slot:${slotId}`, String(slotId), `slot:${slotId}:${category}`]);
}

function summariseLabels(labels: readonly ReviewedLabel[]): WorkspaceLabelCounts {
  const counts: WorkspaceLabelCounts = {
    total: 0,
    accepted: 0,
    rejected: 0,
    byRejectionReason: {},
  };
  for (const label of labels) {
    counts.total += 1;
    if (label.label === "accepted") {
      counts.accepted += 1;
    } else {
      counts.rejected += 1;
      if (label.rejectionReason !== undefined) {
        counts.byRejectionReason[label.rejectionReason] =
          (counts.byRejectionReason[label.rejectionReason] ?? 0) + 1;
      }
    }
  }
  return counts;
}

export function buildEvaluationWorkspace(
  sheet: EvalSheet,
  labelsFile: ReviewedLabelsFile,
): EvaluationWorkspace {
  const slots: WorkspaceSlotStatus[] = sheet.slots.map((slot) => {
    const refs = slotRefsFor(slot.id, slot.category);
    const slotLabels = labelsFile.labels.filter((label) =>
      refs.has(label.sourceRef.trim()),
    );
    const rightsNote =
      slot.rightsNote !== undefined && slot.rightsNote.trim() !== ""
        ? slot.rightsNote.trim()
        : null;
    const highlightCount = slot.reviewedHighlights?.length ?? 0;
    const timeline: WorkspaceTimeline = {
      highlightCount,
      reviewedBy: slot.reviewedBy ?? null,
      reviewedAt: slot.reviewedAt ?? null,
      notes: slot.reviewNotes ?? null,
    };
    const missing: string[] = [];
    if (slot.url === null) missing.push("source URL");
    if (!slot.approved) missing.push("operator approval");
    if (rightsNote === null) missing.push("rights note");
    if (highlightCount === 0) missing.push("timeline review highlights");
    if (slot.reviewedBy === undefined) missing.push("reviewedBy provenance");
    if (slot.reviewedAt === undefined) missing.push("reviewedAt provenance");
    if (slotLabels.length === 0) missing.push("candidate labels");

    let nextAction: string;
    if (slot.url === null) {
      nextAction = "Paste an approved public source URL, then add the rights note.";
    } else if (!slot.approved) {
      nextAction = "Confirm you have the right to process this recording and set approved=true.";
    } else if (rightsNote === null) {
      nextAction = "Add a one-line rightsNote and a source URL.";
    } else if (highlightCount === 0) {
      nextAction = "Watch the source and add the moments you would accept in reviewedHighlights.";
    } else if (slot.reviewedBy === undefined || slot.reviewedAt === undefined) {
      nextAction = "Add reviewedBy and reviewedAt provenance for the timeline review.";
    } else if (slotLabels.length === 0) {
      nextAction = "Run the source, then label every proposed candidate accepted or rejected.";
    } else {
      nextAction = "Complete; confirm the labels validate and rerun eval:report.";
    }

    return {
      id: slot.id,
      category: slot.category,
      platform: slot.platform,
      targetDurationSec: slot.targetDurationSec,
      sourceUrl: slot.url,
      approved: slot.approved,
      rightsNote,
      timeline,
      labels: summariseLabels(slotLabels),
      complete: missing.length === 0,
      missing,
      nextAction,
    };
  });

  return {
    totalSlots: sheet.slots.length,
    completeSlots: slots.filter((slot) => slot.complete).length,
    readySlots: slots.filter((slot) => slot.approved && slot.sourceUrl !== null)
      .length,
    labels: summariseLabels(labelsFile.labels),
    slots,
    commands: {
      validateLabels: "npm run eval:labels",
      importLabels: "npm run eval:labels -- --import <your-labels.json> --apply",
      report: "npm run eval:report -- --json",
    },
  };
}

export function formatEvaluationWorkspace(workspace: EvaluationWorkspace): string {
  const lines: string[] = [];
  lines.push(
    `Evaluation workspace: ${workspace.totalSlots} slot(s), ${workspace.readySlots} approved, ${workspace.completeSlots} complete`,
  );
  lines.push(
    `Real reviewed labels: ${workspace.labels.total} (accepted ${workspace.labels.accepted}, rejected ${workspace.labels.rejected})`,
  );
  for (const slot of workspace.slots) {
    lines.push("");
    lines.push(
      `[${slot.complete ? "x" : " "}] Slot ${slot.id} — ${slot.category} (${slot.platform}, ${slot.targetDurationSec[0]}-${slot.targetDurationSec[1]} s)`,
    );
    lines.push(`    URL: ${slot.sourceUrl ?? "(not set)"}`);
    lines.push(`    rightsNote: ${slot.rightsNote ?? "(not set)"}`);
    lines.push(`    approved: ${slot.approved}`);
    lines.push(
      `    timeline: ${slot.timeline.highlightCount} reviewed highlight(s), reviewedBy ${slot.timeline.reviewedBy ?? "(not set)"}, reviewedAt ${slot.timeline.reviewedAt ?? "(not set)"}`,
    );
    lines.push(
      `    candidate labels: ${slot.labels.total} (accepted ${slot.labels.accepted}, rejected ${slot.labels.rejected})`,
    );
    if (slot.missing.length > 0) lines.push(`    missing: ${slot.missing.join(", ")}`);
    lines.push(`    next: ${slot.nextAction}`);
  }
  lines.push("");
  lines.push("Commands (local files only, no provider calls):");
  lines.push(`  ${workspace.commands.validateLabels}`);
  lines.push(`  ${workspace.commands.importLabels}`);
  lines.push(`  ${workspace.commands.report}`);
  return lines.join("\n");
}
