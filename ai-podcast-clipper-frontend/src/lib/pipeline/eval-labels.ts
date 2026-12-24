/**
 * Real reviewed candidate labels: schema, validation, summary and import/export.
 *
 * This is separate from the synthetic matching fixtures under `tests/fixtures`
 * and from the slot sheet `fixtures/sources.json`. A reviewed label records one
 * human decision about one proposed candidate from one real source:
 *
 *   - which source (`sourceRef`: a slot reference such as `slot:1` or a URL/id)
 *   - which candidate (`candidateId`)
 *   - accepted or rejected
 *   - why (`reason`)
 *   - optional category
 *   - who reviewed it and when (`reviewedBy`, `reviewedAt`)
 *
 * Files carry `kind: "real-reviewed-labels"`. A synthetic fixture is refused by
 * this module, so test maths can never be reported as real-world quality.
 */

import { z } from "zod";

export const REVIEWED_LABELS_KIND = "real-reviewed-labels";

/** The nine reviewed evaluation slot categories in `fixtures/sources.json`. */
export const REVIEWED_LABEL_CATEGORIES = [
  "podcast",
  "interview",
  "movie-compilation",
  "gaming-twitch",
  "gaming-youtube",
  "educational",
  "documentary",
  "short-control",
  "long-stream",
] as const;

/** Structured rejection reasons; `reason` still holds the one-line detail. */
export const REVIEWED_REJECTION_REASONS = [
  "not-self-contained",
  "weak-hook",
  "missing-context",
  "off-topic",
  "duplicate",
  "misleading-title",
  "timing-error",
  "rights-concern",
  "other",
] as const;
export type ReviewedRejectionReason =
  (typeof REVIEWED_REJECTION_REASONS)[number];

export const ReviewedLabelSchema = z
  .object({
    id: z.string().trim().min(1).optional(),
    sourceRef: z.string().trim().min(1),
    candidateId: z.string().trim().min(1),
    label: z.enum(["accepted", "rejected"]),
    reason: z.string().trim().min(1),
    rejectionReason: z.enum(REVIEWED_REJECTION_REASONS).optional(),
    category: z.enum(REVIEWED_LABEL_CATEGORIES).optional(),
    /** Proposed timeline reviewed by the human, in source-global seconds. */
    candidateStartSec: z.number().nonnegative().optional(),
    candidateEndSec: z.number().positive().optional(),
    reviewedBy: z.string().trim().min(1),
    reviewedAt: z
      .string()
      .refine((value) => !Number.isNaN(Date.parse(value)), {
        message: "reviewedAt must be a parseable date",
      }),
  })
  .superRefine((label, ctx) => {
    if (
      label.candidateStartSec !== undefined &&
      label.candidateEndSec !== undefined &&
      label.candidateEndSec <= label.candidateStartSec
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["candidateEndSec"],
        message: "candidateEndSec must be greater than candidateStartSec",
      });
    }
  });

export type ReviewedLabel = z.infer<typeof ReviewedLabelSchema>;

export const ReviewedLabelsFileSchema = z.object({
  kind: z.literal(REVIEWED_LABELS_KIND),
  note: z.string().optional(),
  labels: z.array(ReviewedLabelSchema),
});

export type ReviewedLabelsFile = z.infer<typeof ReviewedLabelsFileSchema>;

export type ReviewedLabelsProblemCode =
  | "SYNTHETIC_NOT_ALLOWED"
  | "INVALID_KIND"
  | "INVALID_FILE"
  | "INVALID_FIELD"
  | "MISSING_REASON"
  | "MISSING_PROVENANCE"
  | "INVALID_DATE"
  | "INVALID_LABEL"
  | "INVALID_CATEGORY"
  | "INVALID_REJECTION_REASON"
  | "INVALID_TIMELINE"
  | "DUPLICATE_ID"
  | "DUPLICATE_CANDIDATE";

export interface ReviewedLabelsProblem {
  index: number | null;
  code: ReviewedLabelsProblemCode;
  message: string;
}

export interface ReviewedLabelsVerdict {
  ok: boolean;
  problems: ReviewedLabelsProblem[];
  file: ReviewedLabelsFile | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function candidateKey(label: {
  sourceRef: string;
  candidateId: string;
}): string {
  return `${label.sourceRef.trim()}\u0000${label.candidateId.trim()}`;
}

function mapIssueToCode(
  path: (string | number)[],
  message: string,
): ReviewedLabelsProblemCode {
  const field = path.map(String).join(".");
  if (field.includes("synthetic")) return "SYNTHETIC_NOT_ALLOWED";
  if (field.endsWith("reason")) return "MISSING_REASON";
  if (field.endsWith("reviewedAt")) {
    return message.includes("parseable") ? "INVALID_DATE" : "MISSING_PROVENANCE";
  }
  if (field.endsWith("reviewedBy")) return "MISSING_PROVENANCE";
  if (field.endsWith("label")) return "INVALID_LABEL";
  if (field.endsWith("category")) return "INVALID_CATEGORY";
  if (field.endsWith("rejectionReason")) return "INVALID_REJECTION_REASON";
  if (field.includes("candidateStartSec") || field.includes("candidateEndSec")) {
    return "INVALID_TIMELINE";
  }
  return "INVALID_FIELD";
}

/**
 * Validate a parsed JSON value as a real reviewed-labels file.
 *
 * Refuses synthetic markers, wrong `kind`, missing reasons/provenance,
 * duplicate ids and two labels for the same (sourceRef, candidateId).
 */
export function validateReviewedLabels(raw: unknown): ReviewedLabelsVerdict {
  const problems: ReviewedLabelsProblem[] = [];

  if (!isRecord(raw)) {
    return {
      ok: false,
      problems: [
        { index: null, code: "INVALID_FILE", message: "labels file must be a JSON object" },
      ],
      file: null,
    };
  }
  if (raw.synthetic === true) {
    return {
      ok: false,
      problems: [
        {
          index: null,
          code: "SYNTHETIC_NOT_ALLOWED",
          message:
            "synthetic fixtures are test data only; they cannot be stored as real reviewed labels",
        },
      ],
      file: null,
    };
  }
  if (raw.kind !== REVIEWED_LABELS_KIND) {
    return {
      ok: false,
      problems: [
        {
          index: null,
          code: "INVALID_KIND",
          message: `kind must be ${JSON.stringify(REVIEWED_LABELS_KIND)}`,
        },
      ],
      file: null,
    };
  }

  const parsed = ReviewedLabelsFileSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const index =
        issue.path[0] === "labels" && typeof issue.path[1] === "number"
          ? issue.path[1]
          : null;
      problems.push({
        index,
        code: mapIssueToCode(issue.path, issue.message),
        message: `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      });
    }
    return { ok: false, problems, file: null };
  }

  const seenIds = new Map<string, number>();
  const seenCandidates = new Map<string, number>();
  parsed.data.labels.forEach((label, index) => {
    if (label.id !== undefined) {
      const previous = seenIds.get(label.id);
      if (previous !== undefined) {
        problems.push({
          index,
          code: "DUPLICATE_ID",
          message: `label id "${label.id}" repeats label ${previous}`,
        });
      } else {
        seenIds.set(label.id, index);
      }
    }
    const key = candidateKey(label);
    const previous = seenCandidates.get(key);
    if (previous !== undefined) {
      problems.push({
        index,
        code: "DUPLICATE_CANDIDATE",
        message: `candidate ${label.candidateId} in source ${label.sourceRef} already has a label at index ${previous}`,
      });
    } else {
      seenCandidates.set(key, index);
    }
  });

  return {
    ok: problems.length === 0,
    problems,
    file: problems.length === 0 ? parsed.data : null,
  };
}

export interface CategoryLabelSummary {
  category: string;
  total: number;
  accepted: number;
  rejected: number;
  acceptanceRate: number | null;
}

export interface ReviewedLabelSummary {
  total: number;
  accepted: number;
  rejected: number;
  /** accepted / total, or null when no real labels exist. */
  acceptanceRate: number | null;
  provenanceComplete: boolean;
  byCategory: CategoryLabelSummary[];
  syntheticExcluded: true;
}

function rate(accepted: number, total: number): number | null {
  return total === 0 ? null : accepted / total;
}

export function summariseReviewedLabels(
  labels: readonly ReviewedLabel[],
): ReviewedLabelSummary {
  let accepted = 0;
  let rejected = 0;
  const groups = new Map<string, { accepted: number; rejected: number }>();

  for (const label of labels) {
    if (label.label === "accepted") accepted += 1;
    else rejected += 1;
    const category = label.category ?? "(uncategorised)";
    const group = groups.get(category) ?? { accepted: 0, rejected: 0 };
    if (label.label === "accepted") group.accepted += 1;
    else group.rejected += 1;
    groups.set(category, group);
  }

  const total = accepted + rejected;
  return {
    total,
    accepted,
    rejected,
    acceptanceRate: rate(accepted, total),
    provenanceComplete: labels.every(
      (label) =>
        label.reviewedBy.trim() !== "" &&
        !Number.isNaN(Date.parse(label.reviewedAt)),
    ),
    byCategory: [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([category, group]) => {
        const categoryTotal = group.accepted + group.rejected;
        return {
          category,
          total: categoryTotal,
          accepted: group.accepted,
          rejected: group.rejected,
          acceptanceRate: rate(group.accepted, categoryTotal),
        };
      }),
    syntheticExcluded: true,
  };
}

function normaliseLabel(label: ReviewedLabel): ReviewedLabel {
  return {
    ...(label.id === undefined ? {} : { id: label.id }),
    sourceRef: label.sourceRef.trim(),
    candidateId: label.candidateId.trim(),
    label: label.label,
    reason: label.reason.trim(),
    ...(label.rejectionReason === undefined
      ? {}
      : { rejectionReason: label.rejectionReason }),
    ...(label.category === undefined ? {} : { category: label.category }),
    ...(label.candidateStartSec === undefined
      ? {}
      : { candidateStartSec: label.candidateStartSec }),
    ...(label.candidateEndSec === undefined
      ? {}
      : { candidateEndSec: label.candidateEndSec }),
    reviewedBy: label.reviewedBy.trim(),
    reviewedAt: label.reviewedAt,
  };
}

function normaliseFile(file: ReviewedLabelsFile): ReviewedLabelsFile {
  return {
    kind: REVIEWED_LABELS_KIND,
    ...(file.note === undefined ? {} : { note: file.note }),
    labels: file.labels.map(normaliseLabel),
  };
}

/** Deterministic UTF-8 JSON for export/import round-trips. */
export function exportReviewedLabels(file: ReviewedLabelsFile): string {
  return `${JSON.stringify(normaliseFile(file), null, 2)}\n`;
}

export type ImportReviewedLabelsResult =
  | {
      ok: true;
      file: ReviewedLabelsFile;
      mergedCount: number;
      added: number;
      json: string;
    }
  | { ok: false; problems: ReviewedLabelsProblem[] };

/**
 * Merge imported labels into an existing file after validating both.
 *
 * The import is all-or-nothing: one duplicate candidate or duplicate id
 * refuses the whole file rather than silently overwriting a human label.
 */
export function importReviewedLabels(
  existing: unknown,
  incoming: unknown,
): ImportReviewedLabelsResult {
  const baseProblems: ReviewedLabelsProblem[] = [];
  let existingFile: ReviewedLabelsFile | null = null;
  if (existing === null || existing === undefined) {
    existingFile = { kind: REVIEWED_LABELS_KIND, labels: [] };
  } else {
    const verdict = validateReviewedLabels(existing);
    if (!verdict.ok || verdict.file === null) {
      baseProblems.push(
        ...verdict.problems.map((problem) => ({
          ...problem,
          message: `existing file: ${problem.message}`,
        })),
      );
    } else {
      existingFile = verdict.file;
    }
  }

  const incomingVerdict = validateReviewedLabels(incoming);
  if (!incomingVerdict.ok || incomingVerdict.file === null) {
    baseProblems.push(
      ...incomingVerdict.problems.map((problem) => ({
        ...problem,
        message: `import file: ${problem.message}`,
      })),
    );
  }

  if (baseProblems.length > 0 || existingFile === null || incomingVerdict.file === null) {
    return { ok: false, problems: baseProblems };
  }

  const seenIds = new Set(
    existingFile.labels
      .map((label) => label.id)
      .filter((id): id is string => id !== undefined),
  );
  const seenCandidates = new Set(existingFile.labels.map(candidateKey));
  const problems: ReviewedLabelsProblem[] = [];
  incomingVerdict.file.labels.forEach((label, index) => {
    if (label.id !== undefined && seenIds.has(label.id)) {
      problems.push({
        index,
        code: "DUPLICATE_ID",
        message: `import label id "${label.id}" already exists`,
      });
    }
    const key = candidateKey(label);
    if (seenCandidates.has(key)) {
      problems.push({
        index,
        code: "DUPLICATE_CANDIDATE",
        message: `candidate ${label.candidateId} in source ${label.sourceRef} already has a label`,
      });
    }
    if (label.id !== undefined) seenIds.add(label.id);
    seenCandidates.add(key);
  });

  if (problems.length > 0) return { ok: false, problems };

  const merged = normaliseFile({
    kind: REVIEWED_LABELS_KIND,
    ...(existingFile.note === undefined ? {} : { note: existingFile.note }),
    labels: [...existingFile.labels, ...incomingVerdict.file.labels],
  });
  return {
    ok: true,
    file: merged,
    mergedCount: merged.labels.length,
    added: incomingVerdict.file.labels.length,
    json: exportReviewedLabels(merged),
  };
}
