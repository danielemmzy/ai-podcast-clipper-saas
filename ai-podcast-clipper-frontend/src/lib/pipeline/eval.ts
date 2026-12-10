/**
 * The evaluation slot sheet and the acceptance verdict (T-030).
 *
 * The eval answers one question — does the pipeline produce clips a human would
 * post, from real sources, without breaking its own rules? — and it is worth
 * building before the URLs exist, because the alternative is discovering after
 * a paid run that nobody agreed what "pass" means.
 *
 * Three pieces, all pure:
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
 *
 * No I/O, no clock, no environment: `scripts/eval-report.ts` reads the sheet
 * and the database and this module decides what the numbers mean.
 */

import { z } from "zod";

import { detectSourceKind } from "../sources/url.ts";

/* ----------------------------------------------------------------- the sheet */

export const EVAL_PLATFORMS = ["youtube", "twitch", "upload"] as const;
export type EvalPlatform = (typeof EVAL_PLATFORMS)[number];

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
  | "NO_SLOTS"
  | "BAD_DURATION"
  | "TOO_LONG"
  | "APPROVED_WITHOUT_URL"
  | "APPROVED_WITHOUT_RIGHTS"
  | "URL_PLATFORM_MISMATCH"
  | "UNSUPPORTED_URL"
  | "UNKNOWN_DEPENDENCY"
  | "SELF_DEPENDENCY";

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
}

export type EvalVerdict = "pass" | "weak" | "fail";

export interface EvalSourceResult {
  label: string;
  sourceId: string;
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
  const shared = Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec);
  if (shared <= 0) return 0;
  const shorter = Math.min(a.endSec - a.startSec, b.endSec - b.startSec);
  return shorter <= 0 ? 0 : shared / shorter;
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

  return {
    label: facts.label,
    sourceId: facts.sourceId,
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
