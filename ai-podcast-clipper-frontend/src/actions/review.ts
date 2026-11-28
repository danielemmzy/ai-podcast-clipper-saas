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
 * Rendering itself is T-027. `requestRender` is the gate that will consume an
 * approval exactly once; until the local queue exists the flag keeps it off, so
 * a click cannot spend an approval on a render that never happens.
 */

import { revalidatePath } from "next/cache";

import { auth } from "~/server/auth";
import { createPrismaCandidateStore } from "~/server/candidate-store";
import { db } from "~/server/db";
import { s3Bucket, s3Client } from "~/server/s3";
import {
  TranscriptUnavailableError,
  createS3TranscriptWords,
} from "~/server/transcript-words";

import type { ReviewAction } from "~/lib/pipeline/review";

/** T-027 flips this once the durable local queue exists. */
const RENDER_QUEUE_ENABLED = false;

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
 * The render gate. It refuses anything not approved, and consumes the approval
 * with one conditional update so a second request cannot render the same clip.
 * The queue is off until T-027, and the refusal says so instead of pretending
 * to enqueue work.
 */
export async function requestRender(input: {
  candidateId: string;
}): Promise<
  | { ok: true; candidateId: string; startSec: number; endSec: number }
  | { ok: false; code: string; message: string }
> {
  const userId = await currentUserId();
  if (userId === null) {
    return failure("UNAUTHORIZED", "Sign in to render a clip.");
  }
  if (!RENDER_QUEUE_ENABLED) {
    return failure(
      "RENDER_QUEUE_DISABLED",
      "The local render queue is not enabled yet (T-027). Approved candidates are kept; nothing is rendered automatically.",
    );
  }

  const result = await createPrismaCandidateStore(db).claimForRender({
    userId,
    candidateId: input.candidateId,
  });
  if (!result.ok) {
    return failure(result.code, result.message);
  }

  revalidatePath("/dashboard");
  return {
    ok: true,
    candidateId: result.candidateId,
    startSec: result.startSec,
    endSec: result.endSec,
  };
}
