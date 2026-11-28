/**
 * Load a chunk's word timings for review (T-025).
 *
 * Nudging must snap to real words, so the server needs the transcript that the
 * worker already produced and stored. This module reads it from object storage
 * and never re-runs ASR: if the transcript is missing, the nudge is refused with
 * a clear code instead of writing unsnapped boundaries.
 *
 * The S3 client is injected so the loader can be tested without credentials or
 * a network. `GetObjectCommand` is the only runtime dependency.
 */

import { GetObjectCommand } from "@aws-sdk/client-s3";

import type { PrismaClient } from "@prisma/client";

import {
  ChunkTranscriptSchema,
  toGlobalWords,
} from "../lib/pipeline/transcript.ts";
import type { TimedWord } from "../lib/pipeline/types.ts";

export type TranscriptUnavailableCode =
  | "MISSING_KEY"
  | "MISSING_OBJECT"
  | "INVALID_TRANSCRIPT";

export class TranscriptUnavailableError extends Error {
  readonly code: TranscriptUnavailableCode;

  constructor(code: TranscriptUnavailableCode, message: string) {
    super(message);
    this.name = "TranscriptUnavailableError";
    this.code = code;
  }
}

export interface TranscriptObjectClient {
  send(command: GetObjectCommand): Promise<{
    Body?: { transformToString(): Promise<string> } | null;
  }>;
}

export interface TranscriptWordsSource {
  /** Global word timings, or a typed refusal. */
  load(chunkId: string): Promise<readonly TimedWord[]>;
}

export function createS3TranscriptWords(options: {
  db: PrismaClient;
  client: TranscriptObjectClient;
  bucket: string;
}): TranscriptWordsSource {
  return {
    async load(chunkId) {
      const chunk = await options.db.chunk.findUnique({
        where: { id: chunkId },
        select: { id: true, transcriptKey: true },
      });
      const transcriptKey = chunk?.transcriptKey ?? null;
      if (transcriptKey === null) {
        throw new TranscriptUnavailableError(
          "MISSING_KEY",
          `Chunk ${chunkId} has no stored transcript, so boundaries cannot be snapped to words.`,
        );
      }

      let text: string;
      try {
        const object = await options.client.send(
          new GetObjectCommand({
            Bucket: options.bucket,
            Key: transcriptKey,
          }),
        );
        if (!object.Body) {
          throw new TranscriptUnavailableError(
            "MISSING_OBJECT",
            `The transcript object for chunk ${chunkId} was empty.`,
          );
        }
        text = await object.Body.transformToString();
      } catch (error) {
        if (error instanceof TranscriptUnavailableError) throw error;
        throw new TranscriptUnavailableError(
          "MISSING_OBJECT",
          `The transcript object for chunk ${chunkId} could not be read.`,
        );
      }

      let parsed;
      try {
        parsed = ChunkTranscriptSchema.parse(JSON.parse(text) as unknown);
      } catch {
        throw new TranscriptUnavailableError(
          "INVALID_TRANSCRIPT",
          `The stored transcript for chunk ${chunkId} is not a valid chunk transcript.`,
        );
      }

      if (parsed.chunkId !== chunkId) {
        throw new TranscriptUnavailableError(
          "INVALID_TRANSCRIPT",
          `The stored transcript belongs to ${parsed.chunkId}, not ${chunkId}.`,
        );
      }

      return toGlobalWords(parsed);
    },
  };
}
