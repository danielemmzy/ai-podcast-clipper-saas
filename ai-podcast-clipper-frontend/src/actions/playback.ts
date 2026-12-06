"use server";

/**
 * Presigned playback for a rendered clip.
 *
 * A candidate's clip is private in the bucket. It becomes playable only after a
 * render job reached `DONE` with an `outputKey` — the key is written by the
 * render queue only after the uploaded object is verified against the file on
 * disk, so a URL here is proof the clip really exists in storage.
 *
 * The URL is short-lived and scoped to exactly that object. Missing or deleted
 * objects surface as a storage error rather than a silent broken player.
 */

import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { s3Bucket, s3Client } from "~/server/s3";

const PLAYBACK_EXPIRES_SEC = 3600;

export type ClipPlaybackResult =
  | { ok: true; url: string; expiresInSec: number }
  | {
      ok: false;
      code:
        | "UNAUTHORIZED"
        | "CANDIDATE_NOT_FOUND"
        | "NOT_RENDERED"
        | "CLIP_MISSING"
        | "SIGN_FAILED";
      message: string;
    };

function failure(
  code: Extract<ClipPlaybackResult, { ok: false }>["code"],
  message: string,
): ClipPlaybackResult {
  return { ok: false, code, message };
}

export async function getCandidatePlaybackUrl(
  candidateId: string,
): Promise<ClipPlaybackResult> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return failure("UNAUTHORIZED", "Sign in to play a clip.");
  }

  const candidate = await db.candidate.findFirst({
    where: { id: candidateId, source: { userId } },
    select: {
      id: true,
      renderJobs: {
        where: { status: "DONE" },
        orderBy: { id: "desc" },
        take: 1,
        select: { outputKey: true },
      },
    },
  });
  if (candidate === null) {
    return failure(
      "CANDIDATE_NOT_FOUND",
      "That candidate does not exist for this account.",
    );
  }

  const job = candidate.renderJobs[0];
  if (job === undefined) {
    return failure(
      "NOT_RENDERED",
      "This candidate has no completed render yet.",
    );
  }
  if (job.outputKey === null || job.outputKey.trim() === "") {
    return failure(
      "CLIP_MISSING",
      "The render job recorded no object key, so the clip cannot be played.",
    );
  }

  try {
    const url = await getSignedUrl(
      s3Client,
      new GetObjectCommand({ Bucket: s3Bucket, Key: job.outputKey }),
      { expiresIn: PLAYBACK_EXPIRES_SEC },
    );
    return { ok: true, url, expiresInSec: PLAYBACK_EXPIRES_SEC };
  } catch (error) {
    return failure(
      "SIGN_FAILED",
      error instanceof Error
        ? error.message
        : "Could not create a playback URL for this clip.",
    );
  }
}
