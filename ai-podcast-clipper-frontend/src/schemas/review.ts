import { z } from "zod";

import {
  EDIT_DESCRIPTION_MAX,
  EDIT_TITLE_MAX,
} from "../lib/pipeline/review.ts";

/**
 * Untrusted edit input from the browser.
 *
 * The same limits `planEdit` enforces are applied here first, so a malformed
 * request is refused before it reaches the store. Trimming happens in the
 * schema, which makes a whitespace-only title fail the minimum length instead
 * of arriving as a "different" title.
 */
export const candidateEditSchema = z
  .object({
    candidateId: z
      .string()
      .trim()
      .min(1, "A candidate id is required.")
      .max(200, "That candidate id is too long."),
    title: z
      .string()
      .trim()
      .min(1, "A candidate title cannot be empty.")
      .max(
        EDIT_TITLE_MAX,
        `A candidate title is limited to ${EDIT_TITLE_MAX} characters.`,
      )
      .optional(),
    description: z
      .string()
      .trim()
      .max(
        EDIT_DESCRIPTION_MAX,
        `A candidate description is limited to ${EDIT_DESCRIPTION_MAX} characters.`,
      )
      .optional(),
  })
  .strict()
  .refine(
    (value) => value.title !== undefined || value.description !== undefined,
    {
      message: "An edit needs a title, a description, or both.",
      path: ["title"],
    },
  );

export type CandidateEditInput = z.infer<typeof candidateEditSchema>;
