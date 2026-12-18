/**
 * The evaluation slot sheet, the acceptance verdict and reviewed-label metrics (T-030).
 *
 * The eval answers one question — does the pipeline produce clips a human would
 * post, from real sources, without breaking its own rules? — and it is worth
 * building before the URLs exist, because the alternative is discovering after
 * a paid run that nobody agreed what "pass" means.
 *
 * Four pieces, all pure:
 *
 *  1. **The sheet.** Which sources are approved, what each is meant to test, and
 *     the operator's rights note. An approved slot without a URL or a rights
 *     note is refused: "approved" is a statement about a specific recording.
 *  2. **The plan.** Only approved slots with a URL are runnable, and the 7-hour
 *     stream runs only once every 2-hour source has passed. Both are ordering
 *     rules the operator asked for, not preferences.
 *  3. **The verdict.** Per source: did it finish, did it stay inside every cap,
 *     and are the windows real? Hard failures and soft weaknesses are reported
 *     separately, so "4 clips instead of 3" is not the same as "a candidate is
 *     outside the source".
 *  4. **Reviewed labels.** When a human has recorded expected highlights and
 *     acceptable timestamp ranges for a source, recall, precision, duplicates,
 *     false positives and ranking are computed against those labels. A source
 *     without labels reports no metrics — absence of labels is never treated as
 *     perfect precision. Synthetic fixtures live in tests and are never mixed
 *     with real reviewed results.
 *
 * No I/O, no clock, no environment: `scripts/eval-report.ts` reads the sheet
 * and the database and this module decides what the numbers mean.
 */

import { z } from "zod";

import { detectSourceKind } from "../sources/url.ts";

/* ----------------------------------------------------------------- the sheet */

export const EVAL_PLATFORMS = ["youtube", "twitch", "upload"] as const;
export type EvalPlatform = (typeof EVAL_PLATFORMS)[number];

/**
 * One human-reviewed highlight.
 *
 * `startSec`/`endSec` is the ideal window; the optional acceptable ranges say
 * how far a proposed boundary may move and still count as the same moment.
 */
export const ReviewedHighlightSchema = z.object({
  id: z.string().min(1).optional(),
  title: z.string().min(1),
  startSec: z.number().nonnegative(),
  endSec: z.number().positive(),
  acceptableStartRange: z.tuple([z.number(), z.number()]).optional(),
  acceptableEndRange: z.tuple([z.number(), z.number()]).optional(),
});
export type ReviewedHighlight = z.infer<typeof ReviewedHighlightSchema>;

export const EvalSlotSchema = z.object({
  id: z.number().int().positive(),
  category: z.string().min(1),
  /** The duration the operator expects, in seconds. Informational except for the ceiling. */
  targetDurationSec: z.tuple([z.number().nonnegative(), z.number().positive()]),
  platform: z.enum(EVAL_PLATFORMS),
  url: z.string().url().nullable(),
  approved: z.boolean(),
  /** One line: why this recording may be processed. */
  rightsNote: z.string().min(1).optional(),
  expectChat: z.boolean().optional(),
  runsOnlyAfter: z.array(z.number().int().positive()).optional(),
  /** Reviewed expected highlights. Empty/absent means no quality metrics yet. */
  reviewedHighlights: z.array(ReviewedHighlightSchema).optional(),
  /** Provenance for human-reviewed labels; never set on synthetic fixtures. */
  reviewedBy: z.string().min(1).optional(),
  reviewedAt: z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), {
      message: "reviewedAt must be a parseable date",
    })
    .optional(),
  reviewNotes: z.string().optional(),
});

export type EvalSlot = z.infer<typeof EvalSlotSchema>;

export const EvalSheetSchema = z.object({
  note: z.string().optional(),
  approvedByOperator: z.boolean(),
  slots: z.array(EvalSlotSchema),
});

export type EvalSheet = z.infer<typeof EvalSheetSchema>;

/** Beyond this the product refuses the source, so the eval must too. */
export const EVAL_MAX_DURATION_SEC = 7 * 3_600;

export type EvalProblemCode =
  | "DUPLICATE_ID"
  | "DUPLICATE_URL"
  | "DUPLICATE_HIGHLIGHT_ID"
  | "NO_SLOTS"
  | "BAD_DURATION"
  | "TOO_LONG"
  | "APPROVED_WITHOUT_URL"
  | "APPROVED_WITHOUT_RIGHTS"
  | "URL_PLATFORM_MISMATCH"
  | "UNSUPPORTED_URL"
  | "UNKNOWN_DEPENDENCY"
  | "SELF_DEPENDENCY"
  | "BAD_REVIEWED_HIGHLIGHT"
  | "OVERLAPPING_REVIEWED_HIGHLIGHTS";

export interface EvalProblem {
  slotId: number | null;
  code: EvalProblemCode;
  message: string;
}

export interface EvalSheetVerdict {
  ok: boolean;
  problems: EvalProblem[];
  /** Slots the operator has approved and given a URL for. */
  approved: EvalSlot[];
}

/**
 * Check the sheet as a document.
 *
 * A slot the operator has not approved is allowed to be empty — that is the
 * current state of `fixtures/sources.json`. Approval is what makes the URL and
 * the rights line mandatory.
 */
export function validateEvalSheet(sheet: EvalSheet): EvalSheetVerdict {
  const problems: EvalProblem[] = [];
  const seen = new Set<number>();
  const seenUrls = new Map<string, number>();

  if (sheet.slots.length === 0) {
    problems.push({
      slotId: null,
      code: "NO_SLOTS",
      message: "the sheet has no slots",
    });
  }

  for (const slot of sheet.slots) {
    if (seen.has(slot.id)) {
      problems.push({
        slotId: slot.id,
        code: "DUPLICATE_ID",
        message: `slot id ${slot.id} appears more than once`,
      });
    }
    seen.add(slot.id);

    const [min, max] = slot.targetDurationSec;
    if (min < 0 || max <= min) {
      problems.push({
        slotId: slot.id,
        code: "BAD_DURATION",
        message: `target duration ${min}–${max} s is not an increasing range`,
      });
    }
    if (max > EVAL_MAX_DURATION_SEC) {
      problems.push({
        slotId: slot.id,
        code: "TOO_LONG",
        message: `${max} s exceeds the seven hour product ceiling`,
      });
    }

    // Reviewed labels are checked wherever they appear, approved or not: a
    // broken label sheet would silently distort precision and recall later.
    const highlights = slot.reviewedHighlights ?? [];
    const seenHighlightIds = new Set<string>();
    const sorted = [...highlights].sort((a, b) => a.startSec - b.startSec);
    for (const highlight of highlights) {
      if (highlight.id !== undefined) {
        if (seenHighlightIds.has(highlight.id)) {
          problems.push({
            slotId: slot.id,
            code: "DUPLICATE_HIGHLIGHT_ID",
            message: `reviewed highlight id "${highlight.id}" appears more than once`,
          });
        }
        seenHighlightIds.add(highlight.id);
      }
      if (highlight.endSec <= highlight.startSec) {
        problems.push({
          slotId: slot.id,
          code: "BAD_REVIEWED_HIGHLIGHT",
          message: `reviewed highlight "${highlight.title}" ends at or before its start`,
        });
      }
      for (const [name, range] of [
        ["acceptableStartRange", highlight.acceptableStartRange],
        ["acceptableEndRange", highlight.acceptableEndRange],
      ] as const) {
        if (range !== undefined && range[1] < range[0]) {
          problems.push({
            slotId: slot.id,
            code: "BAD_REVIEWED_HIGHLIGHT",
            message: `reviewed highlight "${highlight.title}" has an inverted ${name}`,
          });
        }
      }
    }
    for (let index = 1; index < sorted.length; index += 1) {
      const previous = sorted[index - 1]!;
      const current = sorted[index]!;
      if (current.startSec < previous.endSec) {
        problems.push({
          slotId: slot.id,
          code: "OVERLAPPING_REVIEWED_HIGHLIGHTS",
          message: `reviewed highlights "${previous.title}" and "${current.title}" overlap`,
        });
      }
    }

    if (!slot.approved) continue;

    if (slot.url === null) {
      problems.push({
        slotId: slot.id,
        code: "APPROVED_WITHOUT_URL",
        message: "an approved slot must name the recording it approves",
      });
      continue;
    }
    if (slot.rightsNote === undefined || slot.rightsNote.trim() === "") {
      problems.push({
        slotId: slot.id,
        code: "APPROVED_WITHOUT_RIGHTS",
        message: "an approved slot must carry a one-line rights note",
      });
    }

    const normalizedUrl = slot.url.trim();
    const previousSlot = seenUrls.get(normalizedUrl);
    if (previousSlot !== undefined) {
      problems.push({
        slotId: slot.id,
        code: "DUPLICATE_URL",
        message: `slot ${slot.id} repeats the URL already used by slot ${previousSlot}`,
      });
    } else {
      seenUrls.set(normalizedUrl, slot.id);
    }

    // Shape only: whether the recording is public is the probe's job, and this
    // check must not require a network call to answer.
    const detected = detectSourceKind(slot.url);
    if (detected === null) {
      problems.push({
        slotId: slot.id,
        code: "UNSUPPORTED_URL",
        message: "the URL is not a supported public YouTube or Twitch link",
      });
      continue;
    }
    if (slot.platform !== "upload" && detected.toLowerCase() !== slot.platform) {
      problems.push({
        slotId: slot.id,
        code: "URL_PLATFORM_MISMATCH",
        message: `slot is marked ${slot.platform} but the URL is a ${detected.toLowerCase()} link`,
      });
    }
  }

  for (const slot of sheet.slots) {
    for (const dependency of slot.runsOnlyAfter ?? []) {
      if (dependency === slot.id) {
        problems.push({
          slotId: slot.id,
          code: "SELF_DEPENDENCY",
          message: "a slot cannot run only after itself",
        });
      } else if (!seen.has(dependency)) {
        problems.push({
          slotId: slot.id,
          code: "UNKNOWN_DEPENDENCY",
          message: `runsOnlyAfter names slot ${dependency}, which does not exist`,
        });
      }
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    approved: sheet.slots.filter(
      (slot) => slot.approved && slot.url !== null,
    ),
  };
}

export interface EvalPlan {
  /** True when the sheet is valid and nothing is waiting on an unrun slot. */
  ready: boolean;
  problems: EvalProblem[];
  /** Slots to process now, in sheet order. */
  runnable: EvalSlot[];
  /** Slots whose dependencies are not all approved yet. */
  deferred: EvalSlot[];
}

/**
 * Order the approved slots.
 *
 * A long stream is only runnable once every slot it depends on is approved —
 * the seven-hour source costs the most and proves the least if the two-hour
 * sources have not already passed.
 */
export function planEvalRun(sheet: EvalSheet): EvalPlan {
  const verdict = validateEvalSheet(sheet);
  const approvedIds = new Set(verdict.approved.map((slot) => slot.id));

  const runnable: EvalSlot[] = [];
  const deferred: EvalSlot[] = [];
  for (const slot of verdict.approved) {
    const dependencies = slot.runsOnlyAfter ?? [];
    if (dependencies.every((id) => approvedIds.has(id))) runnable.push(slot);
    else deferred.push(slot);
  }

  return {
    ready: verdict.ok && runnable.length === verdict.approved.length,
    problems: verdict.problems,
    runnable,
    deferred,
  };
}

/* ------------------------------------------------------------- the verdict */

export interface EvalChunkFacts {
  id: string;
  status: string;
  attempts: number;
}

export interface EvalCandidateFacts {
  id: string;
  chunkId: string;
  startSec: number;
  endSec: number;
  status: string;
  score: number;
}

export interface EvalSourceFacts {
  /** Human label for the report, e.g. "slot 3 · movie-compilation". */
  label: string;
  sourceId: string;
  durationSec: number | null;
  status: string;
  spentUsd: number;
  chunks: readonly EvalChunkFacts[];
  candidates: readonly EvalCandidateFacts[];
  /** Optional human-reviewed highlights; absence means no quality score. */
  reviewedHighlights?: readonly ReviewedHighlight[];
  category?: string;
}

export type EvalVerdict = "pass" | "weak" | "fail";

/* ------------------------------------------------- reviewed-label metrics */

const CANDIDATE_STATUSES = new Set([
  "PROPOSED",
  "APPROVED",
  "REJECTED",
  "RENDERED",
  "RENDER_FAILED",
]);

/** A candidate matches a label when it overlaps the ideal window this much. */
const MATCH_OVERLAP_MIN = 0.5;

export interface ReviewedMatch {
  labelId: string;
  labelTitle: string;
  candidateId: string;
  /** 1-based rank of the candidate by score (highest score first). */
  rank: number;
}

export interface ReviewedEvaluation {
  /** True only for a source with at least one human-reviewed label. */
  labelled: boolean;
  labelCount: number;
  candidateCount: number;
  /** Label match fraction, or null when the source has no labels. */
  recall: number | null;
  /** Matched-candidate fraction, or null when there are no usable candidates. */
  precision: number | null;
  matched: ReviewedMatch[];
  missed: { labelId: string; labelTitle: string }[];
  falsePositiveIds: string[];
  duplicates: { a: string; b: string; overlapFraction: number }[];
  /** Candidates whose window or status is not valid model output. */
  invalidOutputs: { id: string; reason: string }[];
  /** Where each matched candidate ranks in the full score order. */
  ranking: { labelId: string; labelTitle: string; candidateId: string; rank: number }[];
}

function intersectSeconds(
  a: { startSec: number; endSec: number },
  b: { startSec: number; endSec: number },
): number {
  return Math.max(0, Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec));
}

function overlapOfShorter(
  a: { startSec: number; endSec: number },
  b: { startSec: number; endSec: number },
): number {
  const shared = intersectSeconds(a, b);
  if (shared <= 0) return 0;
  const shorter = Math.min(a.endSec - a.startSec, b.endSec - b.startSec);
  return shorter <= 0 ? 0 : shared / shorter;
}

function labelIdOf(label: ReviewedHighlight, index: number): string {
  return label.id ?? `h${index + 1}`;
}

function matchesLabel(
  candidate: { startSec: number; endSec: number },
  label: ReviewedHighlight,
  index: number,
): boolean {
  const labelId = labelIdOf(label, index);
  if (label.acceptableStartRange !== undefined || label.acceptableEndRange !== undefined) {
    const startOk =
      label.acceptableStartRange === undefined ||
      (candidate.startSec >= label.acceptableStartRange[0] &&
        candidate.startSec <= label.acceptableStartRange[1]);
    const endOk =
      label.acceptableEndRange === undefined ||
      (candidate.endSec >= label.acceptableEndRange[0] &&
        candidate.endSec <= label.acceptableEndRange[1]);
    return startOk && endOk;
  }
  const labelDuration = label.endSec - label.startSec;
  if (labelDuration <= 0) return false;
  // Match against a synthetic window carrying the label id in the message.
  void labelId;
  return intersectSeconds(candidate, label) / labelDuration >= MATCH_OVERLAP_MIN;
}

/**
 * Score proposed candidates against human-reviewed labels.
 *
 * Rules, so the numbers mean one thing:
 *  - invalid output (non-finite, inverted, unknown status) is never counted as
 *    a match, and is reported separately;
 *  - rejected candidates stay in the denominator for precision, because the
 *    model still proposed them;
 *  - each label matches at most one candidate and each candidate at most one
 *    label, choosing the highest-score candidate that fits;
 *  - a pair of candidates sharing more than 60 % of the shorter clip is a
 *    duplicate, reported with its fraction.
 */
export function evaluateReviewedCandidates(input: {
  candidates: readonly EvalCandidateFacts[];
  reviewedHighlights?: readonly ReviewedHighlight[];
}): ReviewedEvaluation {
  const labels = input.reviewedHighlights ?? [];
  const invalidOutputs: { id: string; reason: string }[] = [];
  const usable: EvalCandidateFacts[] = [];

  for (const candidate of input.candidates) {
    if (
      !Number.isFinite(candidate.startSec) ||
      !Number.isFinite(candidate.endSec)
    ) {
      invalidOutputs.push({ id: candidate.id, reason: "non-finite bounds" });
      continue;
    }
    if (candidate.endSec <= candidate.startSec) {
      invalidOutputs.push({ id: candidate.id, reason: "endSec is not after startSec" });
      continue;
    }
    if (!CANDIDATE_STATUSES.has(candidate.status)) {
      invalidOutputs.push({
        id: candidate.id,
        reason: `unknown status ${JSON.stringify(candidate.status)}`,
      });
      continue;
    }
    if (!Number.isFinite(candidate.score)) {
      invalidOutputs.push({ id: candidate.id, reason: "non-finite score" });
      continue;
    }
    usable.push(candidate);
  }

  const duplicates: ReviewedEvaluation["duplicates"] = [];
  for (let i = 0; i < usable.length; i += 1) {
    for (let j = i + 1; j < usable.length; j += 1) {
      const a = usable[i]!;
      const b = usable[j]!;
      const fraction = overlapOfShorter(a, b);
      if (fraction > 0.6) {
        duplicates.push({ a: a.id, b: b.id, overlapFraction: Math.round(fraction * 1000) / 1000 });
      }
    }
  }

  const ranked = [...usable].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const rankById = new Map(ranked.map((candidate, index) => [candidate.id, index + 1]));
  const usedCandidates = new Set<string>();
  const matched: ReviewedMatch[] = [];
  const missed: { labelId: string; labelTitle: string }[] = [];

  labels.forEach((label, index) => {
    const labelId = labelIdOf(label, index);
    const candidates = ranked.filter(
      (candidate) => !usedCandidates.has(candidate.id) && matchesLabel(candidate, label, index),
    );
    const chosen = candidates[0];
    if (chosen === undefined) {
      missed.push({ labelId, labelTitle: label.title });
      return;
    }
    usedCandidates.add(chosen.id);
    matched.push({
      labelId,
      labelTitle: label.title,
      candidateId: chosen.id,
      rank: rankById.get(chosen.id) ?? 0,
    });
  });

  const labelled = labels.length > 0;
  return {
    labelled,
    labelCount: labels.length,
    candidateCount: usable.length,
    recall: labelled ? matched.length / labels.length : null,
    precision: labelled
      ? usable.length > 0
        ? matched.length / usable.length
        : 0
      : null,
    matched,
    missed,
    falsePositiveIds: ranked
      .filter((candidate) => !usedCandidates.has(candidate.id))
      .map((candidate) => candidate.id),
    duplicates,
    invalidOutputs,
    ranking: matched.map((entry) => ({
      labelId: entry.labelId,
      labelTitle: entry.labelTitle,
      candidateId: entry.candidateId,
      rank: entry.rank,
    })),
  };
}

export interface CategoryReviewedSummary {
  category: string;
  labelledSources: number;
  unlabelledSources: number;
  recall: number | null;
  precision: number | null;
  duplicates: number;
  invalidOutputs: number;
}

/**
 * Aggregate reviewed metrics by content category.
 *
 * Means are taken over sources, so one long source cannot dominate. Sources
 * without labels are counted separately and excluded from the means.
 */
export function summariseReviewedByCategory(
  rows: readonly {
    category: string;
    reviewed: ReviewedEvaluation;
  }[],
): CategoryReviewedSummary[] {
  const groups = new Map<
    string,
    { labelled: ReviewedEvaluation[]; unlabelled: number }
  >();
  for (const row of rows) {
    const group = groups.get(row.category) ?? { labelled: [], unlabelled: 0 };
    if (row.reviewed.labelled) group.labelled.push(row.reviewed);
    else group.unlabelled += 1;
    groups.set(row.category, group);
  }

  const mean = (values: (number | null)[]): number | null => {
    const usable = values.filter((value): value is number => value !== null);
    if (usable.length === 0) return null;
    return usable.reduce((total, value) => total + value, 0) / usable.length;
  };

  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([category, group]) => ({
      category,
      labelledSources: group.labelled.length,
      unlabelledSources: group.unlabelled,
      recall: mean(group.labelled.map((entry) => entry.recall)),
      precision: mean(group.labelled.map((entry) => entry.precision)),
      duplicates: group.labelled.reduce(
        (total, entry) => total + entry.duplicates.length,
        0,
      ),
      invalidOutputs: group.labelled.reduce(
        (total, entry) => total + entry.invalidOutputs.length,
        0,
      ),
    }));
}

/* ------------------------------------------------------------- acceptance */

export interface EvalSourceResult {
  label: string;
  sourceId: string;
  /** The slot's category, when the sheet supplied one. */
  category?: string | null;
  verdict: EvalVerdict;
  /** Hard failures. Any entry makes the verdict `fail`. */
  failures: string[];
  /** Soft findings: the run worked but the shortlist is not what we want. */
  weaknesses: string[];
  counts: {
    chunks: number;
    failedChunks: number;
    candidates: number;
    /** Candidates that are not rejected — what the operator could review. */
    reviewable: number;
  };
  spentUsd: number;
  /** Null when the slot has no reviewed labels. */
  reviewed: ReviewedEvaluation | null;
}

export const EVAL_MIN_CLIP_SEC = 20;
export const EVAL_MAX_CLIP_SEC = 45;
export const EVAL_MAX_PER_CHUNK = 3;
export const EVAL_MAX_PER_SOURCE = 40;
export const EVAL_TARGET_MIN = 3;
export const EVAL_TARGET_MAX = 8;
/** Two candidates sharing more than this fraction of the shorter one are duplicates. */
const OVERLAP_LIMIT = 0.6;

function overlapFraction(
  a: { startSec: number; endSec: number },
  b: { startSec: number; endSec: number },
): number {
  return overlapOfShorter(a, b);
}

/**
 * Decide whether one source met the acceptance criteria.
 *
 * Hard failures are rule violations the pipeline promised not to make: a failed
 * chunk, a window outside the source, a cap exceeded, a duplicate. Weaknesses
 * are the judgement calls: fewer than three strong candidates is a disappointing
 * run, not a broken one.
 */
export function evaluateSourceAcceptance(
  facts: EvalSourceFacts,
): EvalSourceResult {
  const failures: string[] = [];
  const weaknesses: string[] = [];

  const failedChunks = facts.chunks.filter(
    (chunk) => chunk.status === "FAILED" || chunk.status === "SKIPPED",
  );

  if (facts.durationSec === null || facts.durationSec <= 0) {
    failures.push("the source has no measured duration");
  }
  if (facts.chunks.length === 0) {
    failures.push("the source has no chunks");
  }
  if (failedChunks.length > 0) {
    failures.push(
      `${failedChunks.length} chunk(s) did not complete: ` +
        failedChunks.map((chunk) => chunk.id).join(", "),
    );
  }
  if (failedChunks.length === 0 && facts.chunks.length > 0) {
    const notDone = facts.chunks.filter(
      (chunk) => chunk.status !== "COMPLETED",
    );
    if (notDone.length > 0) {
      weaknesses.push(
        `${notDone.length} chunk(s) are still not completed; the source is not finished`,
      );
    }
  }

  const reviewable = facts.candidates.filter(
    (candidate) => candidate.status !== "REJECTED",
  );
  if (facts.candidates.length === 0) {
    failures.push("no candidate was drafted");
  }
  if (facts.candidates.length > EVAL_MAX_PER_SOURCE) {
    failures.push(
      `${facts.candidates.length} candidates exceeds the ${EVAL_MAX_PER_SOURCE} per-source cap`,
    );
  }

  const perChunk = new Map<string, number>();
  for (const candidate of facts.candidates) {
    perChunk.set(candidate.chunkId, (perChunk.get(candidate.chunkId) ?? 0) + 1);
  }
  for (const [chunkId, count] of perChunk) {
    if (count > EVAL_MAX_PER_CHUNK) {
      failures.push(
        `chunk ${chunkId} produced ${count} candidates, over the ${EVAL_MAX_PER_CHUNK} cap`,
      );
    }
  }

  const duration = facts.durationSec ?? 0;
  for (const candidate of facts.candidates) {
    const length = candidate.endSec - candidate.startSec;
    if (length < EVAL_MIN_CLIP_SEC - 0.001 || length > EVAL_MAX_CLIP_SEC + 0.001) {
      failures.push(
        `candidate ${candidate.id} is ${length.toFixed(2)} s, outside ${EVAL_MIN_CLIP_SEC}–${EVAL_MAX_CLIP_SEC} s`,
      );
    }
    if (candidate.startSec < -0.001 || candidate.endSec > duration + 0.001) {
      failures.push(
        `candidate ${candidate.id} (${candidate.startSec}–${candidate.endSec} s) is outside the ${duration} s source`,
      );
    }
  }

  for (let i = 0; i < facts.candidates.length; i += 1) {
    for (let j = i + 1; j < facts.candidates.length; j += 1) {
      const a = facts.candidates[i]!;
      const b = facts.candidates[j]!;
      if (overlapFraction(a, b) > OVERLAP_LIMIT) {
        failures.push(
          `candidates ${a.id} and ${b.id} overlap by more than ` +
            `${Math.round(OVERLAP_LIMIT * 100)}% of the shorter clip`,
        );
      }
    }
  }

  if (
    failures.length === 0 &&
    (reviewable.length < EVAL_TARGET_MIN || reviewable.length > EVAL_TARGET_MAX)
  ) {
    weaknesses.push(
      `${reviewable.length} reviewable candidate(s); the target is ${EVAL_TARGET_MIN}–${EVAL_TARGET_MAX}`,
    );
  }

  const reviewed =
    facts.reviewedHighlights !== undefined && facts.reviewedHighlights.length > 0
      ? evaluateReviewedCandidates({
          candidates: facts.candidates,
          reviewedHighlights: facts.reviewedHighlights,
        })
      : null;

  if (reviewed !== null) {
    if (reviewed.invalidOutputs.length > 0) {
      failures.push(
        `${reviewed.invalidOutputs.length} candidate(s) are invalid model output: ` +
          reviewed.invalidOutputs
            .map((entry) => `${entry.id} (${entry.reason})`)
            .join(", "),
      );
    }
    if (reviewed.missed.length > 0) {
      weaknesses.push(
        `missed ${reviewed.missed.length} of ${reviewed.labelCount} reviewed highlight(s): ` +
          reviewed.missed.map((entry) => entry.labelTitle).join(", "),
      );
    }
  }

  return {
    label: facts.label,
    sourceId: facts.sourceId,
    category: facts.category ?? null,
    verdict: failures.length > 0 ? "fail" : weaknesses.length > 0 ? "weak" : "pass",
    failures,
    weaknesses,
    counts: {
      chunks: facts.chunks.length,
      failedChunks: failedChunks.length,
      candidates: facts.candidates.length,
      reviewable: reviewable.length,
    },
    spentUsd: facts.spentUsd,
    reviewed,
  };
}

export interface EvalRunSummary {
  /** True only when every result passed and the spend stayed under the ceiling. */
  pass: boolean;
  results: EvalSourceResult[];
  totals: {
    sources: number;
    passed: number;
    weak: number;
    failed: number;
    spendUsd: number;
  };
  reasons: string[];
}

/**
 * Fold per-source results into the run verdict.
 *
 * A `weak` source does not fail the run — the criteria ask for 3–8 strong
 * candidates "where the content supports them" — but the run is only `pass`
 * when nothing failed and the spend is inside the ceiling.
 */
export function summariseEvalRun(
  results: readonly EvalSourceResult[],
  options: { ceilingUsd: number },
): EvalRunSummary {
  const reasons: string[] = [];
  const failed = results.filter((result) => result.verdict === "fail");
  const weak = results.filter((result) => result.verdict === "weak");
  const passed = results.filter((result) => result.verdict === "pass");
  const spendUsd = results.reduce((total, result) => total + result.spentUsd, 0);

  if (results.length === 0) reasons.push("no source was evaluated");
  if (failed.length > 0) {
    reasons.push(`${failed.length} source(s) failed acceptance`);
  }
  if (!Number.isFinite(options.ceilingUsd) || options.ceilingUsd <= 0) {
    reasons.push("no spend ceiling was supplied");
  } else if (spendUsd > options.ceilingUsd) {
    reasons.push(
      `spend ${spendUsd.toFixed(4)} exceeded the ${options.ceilingUsd.toFixed(2)} ceiling`,
    );
  }

  return {
    pass: reasons.length === 0,
    results: [...results],
    totals: {
      sources: results.length,
      passed: passed.length,
      weak: weak.length,
      failed: failed.length,
      spendUsd,
    },
    reasons,
  };
}
