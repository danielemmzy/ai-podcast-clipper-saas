/**
 * Playback URL resolution, with every effect injected.
 *
 * The rules the browser depends on:
 *
 *  - **Ownership is part of the query.** The candidate is looked up with
 *    `source: { userId }` in the same `findFirst`, so another user's clip is a
 *    `CANDIDATE_NOT_FOUND`, never a leaked URL.
 *  - **Only a completed render is playable.** A candidate with no `DONE`
 *    render job is `NOT_RENDERED`; a `DONE` job whose key is empty is
 *    `CLIP_MISSING`. `DONE` is only written after the uploaded object was
 *    verified, so a URL here is proof the clip exists in storage.
 *  - **The newest job wins.** Ordering by descending id (cuid v1, time-ordered)
 *    yields a deterministic "latest render".
 *  - **The key never leaves the server.** The result carries only a short-lived
 *    URL; the private object key is never placed in a client-facing payload.
 *
 * No S3 client and no `~/env` import live here, so a test drives it with a fake
 * database and a fake presigner.
 */

import type { PrismaClient } from "@prisma/client";

export type PlaybackFailureCode =
  | "CANDIDATE_NOT_FOUND"
  | "NOT_RENDERED"
  | "CLIP_MISSING"
  | "SIGN_FAILED";

export type PlaybackResult =
  | { ok: true; url: string; expiresInSec: number }
  | { ok: false; code: PlaybackFailureCode; message: string };

export interface PlaybackServiceDeps {
  db: PrismaClient;
  /** A short-lived GET for exactly one private object key. */
  presign(key: string): Promise<string>;
  expiresInSec: number;
}

export function createPlaybackService(deps: PlaybackServiceDeps) {
  return {
    async getUrl(input: {
      candidateId: string;
      userId: string;
    }): Promise<PlaybackResult> {
      const candidate = await deps.db.candidate.findFirst({
        where: { id: input.candidateId, source: { userId: input.userId } },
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
        return {
          ok: false,
          code: "CANDIDATE_NOT_FOUND",
          message: "That candidate does not exist for this account.",
        };
      }

      const job = candidate.renderJobs[0];
      if (job === undefined) {
        return {
          ok: false,
          code: "NOT_RENDERED",
          message: "This candidate has no completed render yet.",
        };
      }
      if (job.outputKey === null || job.outputKey.trim() === "") {
        return {
          ok: false,
          code: "CLIP_MISSING",
          message:
            "The render job recorded no object key, so the clip cannot be played.",
        };
      }

      let url: string;
      try {
        url = await deps.presign(job.outputKey);
      } catch (error) {
        return {
          ok: false,
          code: "SIGN_FAILED",
          message:
            error instanceof Error
              ? error.message
              : "Could not create a playback URL for this clip.",
        };
      }

      // Deliberately only the URL. The key and any credentials stay here.
      return { ok: true, url, expiresInSec: deps.expiresInSec };
    },
  };
}

export type PlaybackService = ReturnType<typeof createPlaybackService>;
