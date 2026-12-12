"use server";

/**
 * Review actions (T-025).
 *
 * The server is the only authority: the browser sends an intent and a desired
 * window, and `candidate-store` re-reads the status, checks ownership, snaps to
 * stored word timings and writes the `Feedback` row in one transaction.
 *
 * A nudge needs the transcript, so it is loaded from object storage. If the
 * transcript is missing the nudge is refused with a clear code — the server does
 * not write unsnapped boundaries and does not re-run ASR.
 *
 * Rendering is not part of this module. `~/actions/render` owns the queue: the
 * preflight, the once-only approval claim and the durable `RenderJob`.
 */

import { revalidatePath } from "next/cache";

import { candidateEditSchema } from "~/schemas/review";
import { auth } from "~/server/auth";
import { createPrismaCandidateStore } from "~/server/candidate-store";
import { db } from "~/server/db";
import { s3Bucket, s3Client } from "~/server/s3";
import {
  TranscriptUnavailableError,
  createS3TranscriptWords,
} from "~/server/transcript-words";

import type { ReviewAction } from "~/lib/pipeline/review";

const transcriptWords = createS3TranscriptWords({
  db,
  client: s3Client,
  bucket: s3Bucket,
});

async function currentUserId(): Promise<string | null> {
  const session = await auth();
  return session?.user?.id ?? null;
}

function failure(code: string, message: string) {
  return { ok: false as const, code, message };
}

export type ReviewActionResult =
  | {
      ok: true;
      candidateId: string;
      status: string;
      noop: boolean;
      startSec: number;
      endSec: number;
    }
  | { ok: false; code: string; message: string };

export async function reviewCandidate(input: {
  candidateId: string;
  action: ReviewAction;
  startSec?: number;
  endSec?: number;
  reason?: string;
}): Promise<ReviewActionResult> {
  const userId = await currentUserId();
  if (userId === null) {
    return failure("UNAUTHORIZED", "Sign in to review candidates.");
  }

  const candidate = await db.candidate.findFirst({
    where: { id: input.candidateId, source: { userId } },
    select: { chunkId: true, sourceId: true },
  });
  if (candidate === null) {
    return failure(
      "CANDIDATE_NOT_FOUND",
      "That candidate does not exist for this account.",
    );
  }

  let words;
  if (input.action === "nudge") {
    try {
      words = await transcriptWords.load(candidate.chunkId);
    } catch (error) {
      if (error instanceof TranscriptUnavailableError) {
        return failure(error.code, error.message);
      }
      throw error;
    }
  }

  const result = await createPrismaCandidateStore(db).applyReview({
    userId,
    candidateId: input.candidateId,
    action: input.action,
    ...(input.startSec === undefined ? {} : { startSec: input.startSec }),
    ...(input.endSec === undefined ? {} : { endSec: input.endSec }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    ...(words === undefined ? {} : { words }),
  });

  if (!result.ok) {
    return failure(result.code, result.message);
  }

  revalidatePath(`/dashboard/sources/${candidate.sourceId}`);
  revalidatePath("/dashboard");

  return {
    ok: true,
    candidateId: result.candidateId,
    status: result.status,
    noop: result.noop,
    startSec: result.startSec,
    endSec: result.endSec,
  };
}

/**
 * Correct a candidate's title or description.
 *
 * The browser supplies text and an id, nothing else: the schema rejects any
 * other field, so a client cannot smuggle a status, a user id or a source id
 * into the write. Ownership is re-checked against the session, and the store
 * re-reads the candidate inside its transaction — a candidate owned by another
 * account reads as `CANDIDATE_NOT_FOUND` rather than "forbidden", which keeps
 * the action from confirming that an id exists.
 *
 * An edit is never an approval. The store resets `APPROVED` to `PROPOSED` when
 * the text actually changes, and reports a concurrent change as a refusal
 * rather than overwriting it.
 */
export async function editCandidate(input: unknown): Promise<ReviewActionResult> {
  const parsed = candidateEditSchema.safeParse(input);
  if (!parsed.success) {
    return failure(
      "INVALID_EDIT",
      parsed.error.issues[0]?.message ?? "That edit is not valid.",
    );
  }

  const userId = await currentUserId();
  if (userId === null) {
    return failure("UNAUTHORIZED", "Sign in to edit candidates.");
  }

  const candidate = await db.candidate.findFirst({
    where: { id: parsed.data.candidateId, source: { userId } },
    select: { sourceId: true },
  });
  if (candidate === null) {
    return failure(
      "CANDIDATE_NOT_FOUND",
      "That candidate does not exist for this account.",
    );
  }

  const result = await createPrismaCandidateStore(db).applyReview({
    userId,
    candidateId: parsed.data.candidateId,
    action: "edit",
    ...(parsed.data.title === undefined ? {} : { title: parsed.data.title }),
    ...(parsed.data.description === undefined
      ? {}
      : { description: parsed.data.description }),
  });

  if (!result.ok) {
    return failure(result.code, result.message);
  }

  revalidatePath(`/dashboard/sources/${candidate.sourceId}`);
  revalidatePath("/dashboard");

  return {
    ok: true,
    candidateId: result.candidateId,
    status: result.status,
    noop: result.noop,
    startSec: result.startSec,
    endSec: result.endSec,
  };
}
