/**
 * Short-lived playback of the *source* around one candidate.
 *
 * The review screen can play a candidate only after it has been rendered. That
 * is too late for the decision the operator is actually making, so this mints a
 * signed URL for the stored original and lets the browser seek to the candidate
 * window. Three rules:
 *
 *  - **Owner only.** The candidate is looked up with `source: { userId }` inside
 *    the query, so another account's candidate is `CANDIDATE_NOT_FOUND`.
 *  - **Stored originals only.** An upload has a `source-original` artifact; a
 *    YouTube or Twitch source is analysed from ranges and its original is
 *    deliberately never kept. That is a refusal with a reason, not an error.
 *  - **The key never leaves the server.** Only the signed URL and the window are
 *    returned.
 *
 * Injected ports, no `~/env`, so a test needs neither Prisma nor S3.
 */

import type { PrismaClient } from "@prisma/client";

export type SourcePreviewFailureCode =
  | "CANDIDATE_NOT_FOUND"
  | "SOURCE_NOT_STORED"
  | "SIGN_FAILED";

export type SourcePreviewResult =
  | {
      ok: true;
      url: string;
      startSec: number;
      endSec: number;
      sourceTitle: string | null;
      expiresInSec: number;
    }
  | { ok: false; code: SourcePreviewFailureCode; message: string };

export interface SourcePreviewDeps {
  db: PrismaClient;
  presign(key: string): Promise<string>;
  expiresInSec: number;
}

export function createSourcePreviewService(deps: SourcePreviewDeps) {
  return {
    async getUrl(input: {
      candidateId: string;
      userId: string;
    }): Promise<SourcePreviewResult> {
      const candidate = await deps.db.candidate.findFirst({
        where: { id: input.candidateId, source: { userId: input.userId } },
        select: {
          startSec: true,
          endSec: true,
          userStartSec: true,
          userEndSec: true,
          source: {
            select: {
              id: true,
              title: true,
              artifacts: {
                where: { kind: "source-original" },
                orderBy: { createdAt: "desc" },
                take: 1,
                select: { s3Key: true },
              },
            },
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

      const artifact = candidate.source.artifacts[0];
      const sourceKey = artifact?.s3Key.trim() ?? "";
      if (sourceKey === "") {
        return {
          ok: false,
          code: "SOURCE_NOT_STORED",
          message:
            "This source was analysed from ranges, so no original copy is kept. " +
            "Only an uploaded source can be previewed here.",
        };
      }

      let url: string;
      try {
        url = await deps.presign(sourceKey);
      } catch (error) {
        return {
          ok: false,
          code: "SIGN_FAILED",
          message:
            error instanceof Error
              ? error.message
              : "Could not create a preview URL for this source.",
        };
      }

      // The operator's own edits win when they exist: that is the window the
      // candidate will render.
      const startSec = candidate.userStartSec ?? candidate.startSec;
      const endSec = candidate.userEndSec ?? candidate.endSec;

      return {
        ok: true,
        url,
        startSec,
        endSec,
        sourceTitle: candidate.source.title,
        expiresInSec: deps.expiresInSec,
      };
    },
  };
}

export type SourcePreviewService = ReturnType<typeof createSourcePreviewService>;
