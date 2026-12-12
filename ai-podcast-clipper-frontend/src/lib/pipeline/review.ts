/**
 * Review decisions (T-025), pure and server-authoritative.
 *
 * The UI asks for an action; this module decides whether the action is legal,
 * what boundaries it applies and what `Feedback` row records it. Nothing here
 * trusts the browser's idea of the current status, and nothing renders: a clip
 * is only renderable while it is `APPROVED`.
 *
 * Two rules are worth stating because they are easy to get wrong:
 *
 *  - **A nudge resets approval.** If the boundaries move, the old approval no
 *    longer describes the clip that would be rendered. The operator approves
 *    the new boundaries explicitly.
 *  - **Approval is consumed once.** `consumeApproval` only succeeds from
 *    `APPROVED`; a second render request for the same candidate is refused
 *    rather than rendering twice.
 */

import type { TimedWord } from "./types.ts";
import {
  snapEndToWord,
  snapStartToWord,
  validateCandidate,
} from "./validate.ts";

export type ReviewStatus =
  | "PROPOSED"
  | "APPROVED"
  | "REJECTED"
  | "RENDERED"
  | "RENDER_FAILED";

export type ReviewAction = "approve" | "nudge" | "reject" | "edit";

export type ReviewErrorCode =
  | "not-reviewable"
  | "already-consumed"
  | "not-approved"
  | "transcript-unavailable"
  | "invalid-boundaries"
  | "invalid-edit";

/** Caps that keep an edit a correction, not a rewrite of the model's summary. */
export const EDIT_TITLE_MAX = 120;
export const EDIT_DESCRIPTION_MAX = 800;

export interface CandidateEdit {
  title?: string;
  description?: string;
}

export interface EditDecision {
  status: ReviewStatus;
  title: string;
  description: string;
  feedback: FeedbackWrite | null;
  noop: boolean;
}

export class ReviewError extends Error {
  readonly code: ReviewErrorCode;

  constructor(code: ReviewErrorCode, message: string) {
    super(message);
    this.name = "ReviewError";
    this.code = code;
  }
}

export interface ReviewCandidate {
  id: string;
  status: ReviewStatus;
  startSec: number;
  endSec: number;
  userStartSec: number | null;
  userEndSec: number | null;
}

/** What an edit needs to see and what it may change. */
export interface EditableCandidate {
  id: string;
  status: ReviewStatus;
  title: string;
  description: string;
}

export interface ReviewContext {
  durationSec: number;
  minClipSec: number;
  maxClipSec: number;
  /** Global word timings for the candidate's chunk. Required for a nudge. */
  words?: readonly TimedWord[];
}

export interface FeedbackWrite {
  action: ReviewAction;
  fromStart: number | null;
  fromEnd: number | null;
  toStart: number | null;
  toEnd: number | null;
  reason: string | null;
}

export interface ReviewDecision {
  status: ReviewStatus;
  userStartSec: number | null;
  userEndSec: number | null;
  /** `null` when the action was an idempotent no-op. */
  feedback: FeedbackWrite | null;
  noop: boolean;
}

export interface EffectiveBounds {
  startSec: number;
  endSec: number;
  durationSec: number;
}

function round3(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

/** The bounds a render would use: the operator's, when they exist. */
export function effectiveBounds(
  candidate: Pick<
    ReviewCandidate,
    "startSec" | "endSec" | "userStartSec" | "userEndSec"
  >,
): EffectiveBounds {
  const startSec = candidate.userStartSec ?? candidate.startSec;
  const endSec = candidate.userEndSec ?? candidate.endSec;
  return { startSec, endSec, durationSec: round3(endSec - startSec) };
}

function assertReviewable(
  candidate: ReviewCandidate,
  action: ReviewAction,
): void {
  if (candidate.status === "RENDERED") {
    throw new ReviewError(
      "already-consumed",
      `Candidate ${candidate.id} has already been rendered; its approval is spent.`,
    );
  }
  // A failed render is deliberately reviewable again. The queue never retries
  // it on its own; the operator has to make a fresh decision, and `approve` is
  // the only way to produce the fresh approval the render gate requires.
  if (
    action === "nudge" &&
    candidate.status !== "PROPOSED" &&
    candidate.status !== "APPROVED" &&
    candidate.status !== "RENDER_FAILED"
  ) {
    throw new ReviewError(
      "not-reviewable",
      `Candidate ${candidate.id} is ${candidate.status}; only a proposed, approved or failed-render clip can be nudged.`,
    );
  }
}

/**
 * Edit the candidate's text.
 *
 * The AI's title and description are a proposal like the window is, so the
 * operator may correct them. Two rules keep that honest:
 *
 *  - **An edit is not an approval, and it invalidates one.** A candidate that
 *    was `APPROVED` goes back to `PROPOSED`, because the text the operator
 *    approved is no longer the text on the card. Approval stays a separate,
 *    explicit action.
 *  - **A rendered clip cannot be relabelled into something else.** Once the
 *    approval is consumed the clip exists; a different title belongs to a new
 *    candidate, not a silent edit of a finished render.
 */
export function planEdit(
  candidate: EditableCandidate,
  edit: CandidateEdit,
): EditDecision {
  if (candidate.status === "RENDERED") {
    throw new ReviewError(
      "already-consumed",
      `Candidate ${candidate.id} has already been rendered; its text can no longer change.`,
    );
  }

  const hasTitle = edit.title !== undefined;
  const hasDescription = edit.description !== undefined;
  if (!hasTitle && !hasDescription) {
    throw new ReviewError(
      "invalid-edit",
      "An edit needs a title, a description, or both.",
    );
  }

  let title = candidate.title;
  if (hasTitle) {
    const trimmed = (edit.title ?? "").trim();
    if (trimmed === "") {
      throw new ReviewError("invalid-edit", "A candidate title cannot be empty.");
    }
    if (trimmed.length > EDIT_TITLE_MAX) {
      throw new ReviewError(
        "invalid-edit",
        `A candidate title is limited to ${EDIT_TITLE_MAX} characters.`,
      );
    }
    title = trimmed;
  }

  let description = candidate.description;
  if (hasDescription) {
    const trimmed = (edit.description ?? "").trim();
    if (trimmed.length > EDIT_DESCRIPTION_MAX) {
      throw new ReviewError(
        "invalid-edit",
        `A candidate description is limited to ${EDIT_DESCRIPTION_MAX} characters.`,
      );
    }
    description = trimmed;
  }

  if (title === candidate.title && description === candidate.description) {
    return {
      status: candidate.status,
      title,
      description,
      feedback: null,
      noop: true,
    };
  }

  const changed = [
    title === candidate.title ? null : "title",
    description === candidate.description ? null : "description",
  ].filter((field): field is string => field !== null);

  return {
    // Text is part of what the operator approved.
    status: candidate.status === "APPROVED" ? "PROPOSED" : candidate.status,
    title,
    description,
    feedback: {
      action: "edit",
      fromStart: null,
      fromEnd: null,
      toStart: null,
      toEnd: null,
      reason: `edited ${changed.join(" and ")}`,
    },
    noop: false,
  };
}

/**
 * Snap the requested boundaries to word edges and re-validate the duration.
 * Returns the validated global bounds, never a best-effort guess.
 */
export function snapNudge(
  candidate: ReviewCandidate,
  requested: { startSec: number; endSec: number },
  context: ReviewContext,
): { startSec: number; endSec: number; durationSec: number } {
  if (context.words === undefined || context.words.length === 0) {
    throw new ReviewError(
      "transcript-unavailable",
      "Word timings are not available for this chunk, so a boundary nudge cannot be snapped. Re-run the chunk or keep the original boundaries.",
    );
  }
  if (
    !Number.isFinite(requested.startSec) ||
    !Number.isFinite(requested.endSec) ||
    requested.endSec <= requested.startSec
  ) {
    throw new ReviewError(
      "invalid-boundaries",
      `Nudge window ${requested.startSec} -> ${requested.endSec} is not a positive range.`,
    );
  }

  const start = snapStartToWord(context.words, requested.startSec);
  const end = snapEndToWord(context.words, requested.endSec);

  // Snapping may move an edge slightly, but it must not turn a deliberate
  // 100-second selection into a silently trimmed 30-second clip. The render
  // queue trims when it renders; a review nudge is explicit.
  const snappedDuration = end.value - start.value;
  const minRequired =
    context.durationSec < context.minClipSec ? 0 : context.minClipSec;
  if (snappedDuration < minRequired || snappedDuration > context.maxClipSec) {
    throw new ReviewError(
      "invalid-boundaries",
      `Nudge snapped to ${snappedDuration.toFixed(1)} s, outside the ${minRequired}-${context.maxClipSec} s window.`,
    );
  }

  const validation = validateCandidate(
    { startSec: start.value, endSec: end.value },
    {
      durationSec: context.durationSec,
      minClipSec: context.minClipSec,
      maxClipSec: context.maxClipSec,
      words: [...context.words],
    },
  );

  if (!validation.ok || validation.candidate === null) {
    throw new ReviewError(
      "invalid-boundaries",
      validation.issues.map((issue) => issue.message).join("; "),
    );
  }

  return {
    startSec: validation.candidate.startSec,
    endSec: validation.candidate.endSec,
    durationSec: round3(validation.candidate.durationSec),
  };
}

/**
 * Decide one review action. Idempotent repeats are no-ops with `feedback:null`,
 * so a double click does not write two identical feedback rows.
 */
export function decideReview(
  candidate: ReviewCandidate,
  action: ReviewAction,
  context: ReviewContext,
  options: { startSec?: number; endSec?: number; reason?: string } = {},
): ReviewDecision {
  assertReviewable(candidate, action);

  if (action === "approve") {
    if (candidate.status === "APPROVED") {
      return {
        status: "APPROVED",
        userStartSec: candidate.userStartSec,
        userEndSec: candidate.userEndSec,
        feedback: null,
        noop: true,
      };
    }
    const bounds = effectiveBounds(candidate);
    return {
      status: "APPROVED",
      userStartSec: candidate.userStartSec,
      userEndSec: candidate.userEndSec,
      feedback: {
        action: "approve",
        fromStart: bounds.startSec,
        fromEnd: bounds.endSec,
        toStart: null,
        toEnd: null,
        reason: options.reason ?? null,
      },
      noop: false,
    };
  }

  if (action === "reject") {
    if (candidate.status === "REJECTED") {
      return {
        status: "REJECTED",
        userStartSec: candidate.userStartSec,
        userEndSec: candidate.userEndSec,
        feedback: null,
        noop: true,
      };
    }
    const bounds = effectiveBounds(candidate);
    return {
      status: "REJECTED",
      userStartSec: candidate.userStartSec,
      userEndSec: candidate.userEndSec,
      feedback: {
        action: "reject",
        fromStart: bounds.startSec,
        fromEnd: bounds.endSec,
        toStart: null,
        toEnd: null,
        reason: options.reason ?? null,
      },
      noop: false,
    };
  }

  if (options.startSec === undefined || options.endSec === undefined) {
    throw new ReviewError(
      "invalid-boundaries",
      "A nudge needs both a start and an end.",
    );
  }

  const snapped = snapNudge(
    candidate,
    { startSec: options.startSec, endSec: options.endSec },
    context,
  );
  const before = effectiveBounds(candidate);

  if (
    Math.abs(snapped.startSec - before.startSec) < 1e-3 &&
    Math.abs(snapped.endSec - before.endSec) < 1e-3
  ) {
    return {
      status: candidate.status,
      userStartSec: candidate.userStartSec,
      userEndSec: candidate.userEndSec,
      feedback: null,
      noop: true,
    };
  }

  return {
    // Moving the boundaries invalidates the approval that described the old clip.
    status: "PROPOSED",
    userStartSec: snapped.startSec,
    userEndSec: snapped.endSec,
    feedback: {
      action: "nudge",
      fromStart: before.startSec,
      fromEnd: before.endSec,
      toStart: snapped.startSec,
      toEnd: snapped.endSec,
      reason: options.reason ?? null,
    },
    noop: false,
  };
}

/**
 * The render gate. Throws before any ffmpeg spawn when the candidate is not
 * approved; returns the exact bounds to render.
 */
export function assertRenderable(candidate: ReviewCandidate): EffectiveBounds {
  if (candidate.status !== "APPROVED") {
    throw new ReviewError(
      "not-approved",
      `Candidate ${candidate.id} is ${candidate.status}; only an approved candidate may be rendered.`,
    );
  }
  const bounds = effectiveBounds(candidate);
  if (
    !Number.isFinite(bounds.startSec) ||
    !Number.isFinite(bounds.endSec) ||
    bounds.durationSec <= 0
  ) {
    throw new ReviewError(
      "invalid-boundaries",
      `Candidate ${candidate.id} has invalid render bounds ${bounds.startSec} -> ${bounds.endSec}.`,
    );
  }
  return bounds;
}

/**
 * The pure half of "an approval cannot be consumed twice". The store performs
 * the same transition as a conditional update, so two concurrent render
 * requests have exactly one winner.
 */
export function consumeApproval(candidate: ReviewCandidate): EffectiveBounds {
  if (candidate.status === "RENDERED") {
    throw new ReviewError(
      "already-consumed",
      `Candidate ${candidate.id} has already been rendered; its approval is spent.`,
    );
  }
  const bounds = assertRenderable(candidate);
  return bounds;
}
