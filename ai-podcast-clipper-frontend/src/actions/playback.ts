"use server";

/**
 * Presigned playback for a rendered clip.
 *
 * The rules and the query live in `~/server/playback-service`, which is tested
 * offline with a fake database and presigner. This file only wires the real
 * database and S3 signing, and gates on the session so an unauthenticated
 * request never reaches the service.
 */

import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { createPlaybackService } from "~/server/playback-service";
import type { PlaybackResult } from "~/server/playback-service";
import { s3Bucket, s3Client } from "~/server/s3";

const PLAYBACK_EXPIRES_SEC = 3600;

const playback = createPlaybackService({
  db,
  async presign(key) {
    return getSignedUrl(
      s3Client,
      new GetObjectCommand({ Bucket: s3Bucket, Key: key }),
      { expiresIn: PLAYBACK_EXPIRES_SEC },
    );
  },
  expiresInSec: PLAYBACK_EXPIRES_SEC,
});

export type ClipPlaybackResult =
  | PlaybackResult
  | { ok: false; code: "UNAUTHORIZED"; message: string };

export async function getCandidatePlaybackUrl(
  candidateId: string,
): Promise<ClipPlaybackResult> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return { ok: false, code: "UNAUTHORIZED", message: "Sign in to play a clip." };
  }
  return playback.getUrl({ candidateId, userId });
}
