import test from "node:test";
import assert from "node:assert/strict";

import {
  EDIT_DESCRIPTION_MAX,
  EDIT_TITLE_MAX,
  ReviewError,
  assertRenderable,
  consumeApproval,
  decideReview,
  effectiveBounds,
  planEdit,
  snapNudge,
} from "../../src/lib/pipeline/review.ts";
import type {
  EditableCandidate,
  ReviewCandidate,
  ReviewContext,
} from "../../src/lib/pipeline/review.ts";

const WORDS = [
  { word: "we", start: 99.8, end: 100.5 },
  { word: "shipped", start: 100.5, end: 101.2 },
  { word: "it", start: 101.2, end: 101.5 },
  { word: "and", start: 129.5, end: 129.8 },
  { word: "won", start: 129.8, end: 130.4 },
];

const CONTEXT: ReviewContext = {
  durationSec: 3_600,
  minClipSec: 20,
  maxClipSec: 45,
  words: WORDS,
};

function candidate(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    id: "candidate-1",
    status: "PROPOSED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
    ...overrides,
  };
}

/* --------------------------------------------------------------- approve */

test("approving a proposed clip writes the exact bounds and status", () => {
  const decision = decideReview(candidate(), "approve", CONTEXT);

  assert.equal(decision.status, "APPROVED");
  assert.equal(decision.noop, false);
  assert.deepEqual(decision.feedback, {
    action: "approve",
    fromStart: 100,
    fromEnd: 130,
    toStart: null,
    toEnd: null,
    reason: null,
  });
});

test("approving an approved clip is an idempotent no-op", () => {
  const decision = decideReview(
    candidate({ status: "APPROVED" }),
    "approve",
    CONTEXT,
  );

  assert.equal(decision.noop, true);
  assert.equal(decision.feedback, null);
  assert.equal(decision.status, "APPROVED");
});

test("approving after a nudge keeps the nudged bounds", () => {
  const decision = decideReview(
    candidate({ userStartSec: 99.8, userEndSec: 130.4 }),
    "approve",
    CONTEXT,
  );

  assert.deepEqual(decision.feedback, {
    action: "approve",
    fromStart: 99.8,
    fromEnd: 130.4,
    toStart: null,
    toEnd: null,
    reason: null,
  });
});

/* ---------------------------------------------------------------- reject */

test("rejecting an approved clip is allowed before it is rendered", () => {
  const decision = decideReview(
    candidate({ status: "APPROVED" }),
    "reject",
    CONTEXT,
    {
      reason: "not on brand",
    },
  );

  assert.equal(decision.status, "REJECTED");
  assert.equal(decision.feedback?.action, "reject");
  assert.equal(decision.feedback?.reason, "not on brand");
});

test("rejecting twice is a no-op", () => {
  const decision = decideReview(
    candidate({ status: "REJECTED" }),
    "reject",
    CONTEXT,
  );

  assert.equal(decision.noop, true);
  assert.equal(decision.feedback, null);
});

/* ----------------------------------------------------------------- nudge */

test("a nudge snaps to word edges and resets approval", () => {
  const decision = decideReview(
    candidate({ status: "APPROVED", startSec: 100, endSec: 130 }),
    "nudge",
    CONTEXT,
    { startSec: 100.1, endSec: 129.9 },
  );

  assert.equal(decision.status, "PROPOSED");
  assert.equal(decision.userStartSec, 99.8);
  assert.equal(decision.userEndSec, 130.4);
  assert.deepEqual(decision.feedback, {
    action: "nudge",
    fromStart: 100,
    fromEnd: 130,
    toStart: 99.8,
    toEnd: 130.4,
    reason: null,
  });
});

test("a nudge that snaps back to the same bounds is a no-op", () => {
  const decision = decideReview(
    candidate({ startSec: 99.8, endSec: 130.4 }),
    "nudge",
    CONTEXT,
    {
      startSec: 99.8,
      endSec: 130.4,
    },
  );

  assert.equal(decision.noop, true);
  assert.equal(decision.feedback, null);
});

test("a nudge without word timings is refused, never written unsnapped", () => {
  assert.throws(
    () =>
      decideReview(
        candidate(),
        "nudge",
        { ...CONTEXT, words: [] },
        {
          startSec: 100,
          endSec: 130,
        },
      ),
    (error: unknown) =>
      error instanceof ReviewError && error.code === "transcript-unavailable",
  );
});

test("a nudge that leaves the 20-45 second window is refused", () => {
  assert.throws(
    () =>
      decideReview(candidate(), "nudge", CONTEXT, {
        startSec: 100,
        endSec: 105,
      }),
    (error: unknown) =>
      error instanceof ReviewError && error.code === "invalid-boundaries",
  );
  assert.throws(
    () =>
      decideReview(candidate(), "nudge", CONTEXT, {
        startSec: 100,
        endSec: 200,
      }),
    (error: unknown) =>
      error instanceof ReviewError && error.code === "invalid-boundaries",
  );
});

test("snapNudge returns global, validated bounds", () => {
  const snapped = snapNudge(
    candidate(),
    { startSec: 100.2, endSec: 129.9 },
    CONTEXT,
  );

  assert.deepEqual(snapped, {
    startSec: 99.8,
    endSec: 130.4,
    durationSec: 30.6,
  });
});

/* ---------------------------------------------------------------- render */

test("only an approved candidate is renderable", () => {
  assert.throws(
    () => assertRenderable(candidate()),
    (error: unknown) =>
      error instanceof ReviewError && error.code === "not-approved",
  );
  assert.deepEqual(assertRenderable(candidate({ status: "APPROVED" })), {
    startSec: 100,
    endSec: 130,
    durationSec: 30,
  });
});

test("the render bounds are the operator's, when they exist", () => {
  assert.deepEqual(
    effectiveBounds(candidate({ userStartSec: 99.8, userEndSec: 130.4 })),
    { startSec: 99.8, endSec: 130.4, durationSec: 30.6 },
  );
});

test("an approval cannot be consumed twice", () => {
  assert.doesNotThrow(() => consumeApproval(candidate({ status: "APPROVED" })));

  assert.throws(
    () => consumeApproval(candidate({ status: "RENDERED" })),
    (error: unknown) =>
      error instanceof ReviewError && error.code === "already-consumed",
  );
});

test("a failed render must be re-approved, not silently retried", () => {
  const decision = decideReview(
    candidate({ status: "RENDER_FAILED" }),
    "approve",
    CONTEXT,
  );

  assert.equal(decision.status, "APPROVED");
  assert.equal(decision.noop, false);
  assert.deepEqual(decision.feedback, {
    action: "approve",
    fromStart: 100,
    fromEnd: 130,
    toStart: null,
    toEnd: null,
    reason: null,
  });
});

test("a failed render is still not renderable until it is approved again", () => {
  assert.throws(
    () => assertRenderable(candidate({ status: "RENDER_FAILED" })),
    (error: unknown) =>
      error instanceof ReviewError && error.code === "not-approved",
  );
});

/* ------------------------------------------------------------------ edit */

function editable(
  overrides: Partial<EditableCandidate> = {},
): EditableCandidate {
  return {
    id: "candidate-1",
    status: "PROPOSED",
    title: "The moment we shipped it",
    description: "A short description of the moment.",
    ...overrides,
  };
}

function editError(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof ReviewError) return error.code;
    throw error;
  }
  throw new Error("expected the edit to be refused");
}

test("a title-only edit keeps the description and records what changed", () => {
  const decision = planEdit(editable(), { title: "  A better title  " });

  assert.equal(decision.status, "PROPOSED");
  assert.equal(decision.title, "A better title");
  assert.equal(decision.description, "A short description of the moment.");
  assert.equal(decision.noop, false);
  assert.deepEqual(decision.feedback, {
    action: "edit",
    fromStart: null,
    fromEnd: null,
    toStart: null,
    toEnd: null,
    reason: "edited title",
  });
});

test("a description-only edit keeps the title", () => {
  const decision = planEdit(editable(), { description: "Corrected text." });

  assert.equal(decision.title, "The moment we shipped it");
  assert.equal(decision.description, "Corrected text.");
  assert.equal(decision.feedback?.reason, "edited description");
});

test("editing both fields records both, in a stable order", () => {
  const decision = planEdit(editable(), {
    description: "New description.",
    title: "New title",
  });

  assert.equal(decision.feedback?.reason, "edited title and description");
  assert.equal(decision.title, "New title");
  assert.equal(decision.description, "New description.");
});

test("an empty or whitespace-only title is refused", () => {
  assert.equal(editError(() => planEdit(editable(), { title: "" })), "invalid-edit");
  assert.equal(
    editError(() => planEdit(editable(), { title: "   \n  " })),
    "invalid-edit",
  );
});

test("an edit with no fields at all is refused", () => {
  assert.equal(editError(() => planEdit(editable(), {})), "invalid-edit");
});

test("the title and description limits are enforced exactly", () => {
  const atLimit = "x".repeat(EDIT_TITLE_MAX);
  assert.equal(planEdit(editable(), { title: atLimit }).title, atLimit);
  assert.equal(
    editError(() => planEdit(editable(), { title: atLimit + "x" })),
    "invalid-edit",
  );

  const descriptionAtLimit = "y".repeat(EDIT_DESCRIPTION_MAX);
  assert.equal(
    planEdit(editable(), { description: descriptionAtLimit }).description,
    descriptionAtLimit,
  );
  assert.equal(
    editError(() =>
      planEdit(editable(), { description: descriptionAtLimit + "y" }),
    ),
    "invalid-edit",
  );
});

test("a description may be cleared, because it is optional", () => {
  const decision = planEdit(editable(), { description: "" });

  assert.equal(decision.description, "");
  assert.equal(decision.noop, false);
  assert.equal(decision.feedback?.reason, "edited description");
});

test("a no-op edit preserves status and approval and writes no feedback", () => {
  const approved = editable({ status: "APPROVED" });
  const decision = planEdit(approved, {
    // Whitespace is trimmed before comparison, so this is the same text.
    title: `  ${approved.title}  `,
    description: approved.description,
  });

  assert.equal(decision.noop, true);
  assert.equal(decision.status, "APPROVED");
  assert.equal(decision.feedback, null);
});

test("a meaningful edit invalidates an approval", () => {
  const decision = planEdit(editable({ status: "APPROVED" }), {
    title: "Different wording",
  });

  assert.equal(decision.status, "PROPOSED");
  assert.equal(decision.noop, false);
});

test("editing a proposed or failed-render candidate keeps its status", () => {
  const proposed = planEdit(editable(), { title: "New" });
  assert.equal(proposed.status, "PROPOSED");

  const failed = planEdit(editable({ status: "RENDER_FAILED" }), {
    title: "New",
  });
  assert.equal(failed.status, "RENDER_FAILED");
});

test("a rendered clip's text cannot be changed", () => {
  assert.equal(
    editError(() => planEdit(editable({ status: "RENDERED" }), { title: "New" })),
    "already-consumed",
  );
});
