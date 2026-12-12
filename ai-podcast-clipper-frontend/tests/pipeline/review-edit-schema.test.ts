import test from "node:test";
import assert from "node:assert/strict";

import {
  EDIT_DESCRIPTION_MAX,
  EDIT_TITLE_MAX,
} from "../../src/lib/pipeline/review.ts";
import { candidateEditSchema } from "../../src/schemas/review.ts";

/**
 * The action parses untrusted browser input with this schema. These tests pin
 * the parts that matter: only known fields survive, and the same caps the
 * planner enforces are applied before the store is reached.
 */

test("a valid partial edit is accepted and trimmed", () => {
  const parsed = candidateEditSchema.safeParse({
    candidateId: "candidate-1",
    title: "  A corrected title  ",
  });

  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.deepEqual(parsed.data, {
    candidateId: "candidate-1",
    title: "A corrected title",
  });
});

test("an edit carrying only a description is accepted", () => {
  const parsed = candidateEditSchema.safeParse({
    candidateId: "candidate-1",
    description: "Only the description changed.",
  });

  assert.equal(parsed.success, true);
});

test("an empty title, a missing candidate id or no fields are refused", () => {
  assert.equal(
    candidateEditSchema.safeParse({ candidateId: "candidate-1", title: "" })
      .success,
    false,
  );
  assert.equal(
    candidateEditSchema.safeParse({ candidateId: "candidate-1", title: "   " })
      .success,
    false,
  );
  assert.equal(
    candidateEditSchema.safeParse({ candidateId: "", title: "x" }).success,
    false,
  );
  assert.equal(
    candidateEditSchema.safeParse({ candidateId: "candidate-1" }).success,
    false,
  );
});

test("the length caps match the planner's", () => {
  assert.equal(
    candidateEditSchema.safeParse({
      candidateId: "candidate-1",
      title: "x".repeat(EDIT_TITLE_MAX),
    }).success,
    true,
  );
  assert.equal(
    candidateEditSchema.safeParse({
      candidateId: "candidate-1",
      title: "x".repeat(EDIT_TITLE_MAX + 1),
    }).success,
    false,
  );
  assert.equal(
    candidateEditSchema.safeParse({
      candidateId: "candidate-1",
      description: "y".repeat(EDIT_DESCRIPTION_MAX),
    }).success,
    true,
  );
  assert.equal(
    candidateEditSchema.safeParse({
      candidateId: "candidate-1",
      description: "y".repeat(EDIT_DESCRIPTION_MAX + 1),
    }).success,
    false,
  );
});

test("client-supplied status or ownership fields are rejected, not ignored", () => {
  const parsed = candidateEditSchema.safeParse({
    candidateId: "candidate-1",
    title: "New title",
    status: "APPROVED",
    userId: "someone-else",
    sourceId: "source-9",
  });

  assert.equal(parsed.success, false);
});
