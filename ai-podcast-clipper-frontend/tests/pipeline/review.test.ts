import test from "node:test";
import assert from "node:assert/strict";

import {
  ReviewError,
  assertRenderable,
  consumeApproval,
  decideReview,
  effectiveBounds,
  snapNudge,
} from "../../src/lib/pipeline/review.ts";
import type {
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
