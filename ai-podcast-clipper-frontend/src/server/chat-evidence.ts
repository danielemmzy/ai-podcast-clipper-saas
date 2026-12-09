/**
 * Durable Twitch chat evidence for one chunk.
 *
 * The decision logic is pure (`lib/pipeline/chat-evidence.ts`); this module is
 * the boundary: it reads the chunk and its source, asks the registry for the
 * chunk window's message offsets, and stores the normalised buckets next to the
 * rest of the chunk's artefacts.
 *
 * Three rules, each of which exists because of a failure mode:
 *
 *  - **Chat is optional.** Every external failure (auth, rate limit, timeout, a
 *    VOD whose chat was disabled, a deleted replay) becomes a typed refusal the
 *    caller reports and ignores. It never throws into a scan or a draft.
 *  - **Stored, not re-fetched.** The evidence is written as a `chunk-chat`
 *    artefact so a re-draft or a second pass re-reads it instead of hitting
 *    Twitch again.
 *  - **Own window only.** A chunk asks for its own `[startSec, endSec)`, so the
 *    30 s overlap produces two independent, globally aligned series.
 *
 * Nothing here dispatches GPU work, spends money, or writes to the worker's own
 * objects (`chunk-audio`, `chunk-segment` are read-only to this module).
 */

import { createHash } from "node:crypto";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import type { S3Client } from "@aws-sdk/client-s3";
import type { PrismaClient } from "@prisma/client";

import type { ChatBucket } from "../lib/contracts.ts";
import { ChatBucketSchema } from "../lib/contracts.ts";
import {
  buildChatBuckets,
  chatEvidenceKey,
  serializeChatEvidence,
} from "../lib/pipeline/chat-evidence.ts";
import type { SourceRegistry } from "../lib/sources/types.ts";

/** Kind recorded on the `Artifact` row. Deliberately not a retention kind. */
export const CHUNK_CHAT_KIND = "chunk-chat";

export interface ChatEvidenceObjects {
  readText(key: string): Promise<string>;
  writeText(key: string, body: string, contentType: string): Promise<void>;
}

export interface ChatEvidenceDeps {
  db: PrismaClient;
  registry: SourceRegistry;
  objects: ChatEvidenceObjects;
}

export type ChatEvidenceRefusal =
  | "CHUNK_MISSING"
  | "SOURCE_MISSING"
  | "NOT_TWITCH"
  | "CHAT_DISABLED"
  | "CHAT_UNAVAILABLE"
  | "STORE_UNAVAILABLE";

export type ChatEvidenceOutcome =
  | {
      ok: true;
      chunkId: string;
      buckets: ChatBucket[];
      /** Messages counted inside the window, after filtering. */
      messageCount: number;
      /** True when a new object + artefact row were written. */
      stored: boolean;
    }
  | { ok: false; chunkId: string; code: ChatEvidenceRefusal; message: string };

function countMessages(buckets: readonly ChatBucket[]): number {
  return buckets.reduce((total, bucket) => total + bucket.count, 0);
}

export interface ChatEvidenceService {
  /** Fetch this chunk's chat replay and persist it. Idempotent. */
  refreshChunkChat(chunkId: string): Promise<ChatEvidenceOutcome>;

  /** Read previously stored evidence, or null when there is none. */
  loadChunkChat(chunkId: string): Promise<ChatBucket[] | null>;
}

/**
 * The bucket-backed object port. Chat evidence is a normal private object under
 * the `chunks/` prefix the retention policy already knows about; it is not added
 * to `RETENTION_KINDS`, so it is kept as evidence.
 */
export function createS3ChatEvidenceObjects(options: {
  client: Pick<S3Client, "send">;
  bucket: string;
}): ChatEvidenceObjects {
  return {
    async readText(key: string): Promise<string> {
      const object = await options.client.send(
        new GetObjectCommand({ Bucket: options.bucket, Key: key }),
      );
      if (!object.Body) throw new Error(`object ${key} has no body`);
      return object.Body.transformToString();
    },

    async writeText(
      key: string,
      body: string,
      contentType: string,
    ): Promise<void> {
      await options.client.send(
        new PutObjectCommand({
          Bucket: options.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
      );
    },
  };
}

export function createChatEvidenceService(
  deps: ChatEvidenceDeps,
): ChatEvidenceService {
  async function loadStored(
    chunkId: string,
  ): Promise<{ buckets: ChatBucket[]; key: string } | null> {
    const artifact = await deps.db.artifact.findFirst({
      where: { chunkId, kind: CHUNK_CHAT_KIND },
      orderBy: { createdAt: "desc" },
      select: { s3Key: true },
    });
    if (artifact === null) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(await deps.objects.readText(artifact.s3Key));
    } catch {
      return null;
    }
    if (typeof parsed !== "object" || parsed === null) return null;
    const raw = (parsed as { chat?: unknown }).chat;
    if (!Array.isArray(raw)) return null;

    const buckets: ChatBucket[] = [];
    for (const entry of raw) {
      const bucket = ChatBucketSchema.safeParse(entry);
      if (!bucket.success) return null;
      buckets.push(bucket.data);
    }
    return { buckets, key: artifact.s3Key };
  }

  return {
    async refreshChunkChat(chunkId: string): Promise<ChatEvidenceOutcome> {
      const chunk = await deps.db.chunk.findUnique({
        where: { id: chunkId },
        select: { id: true, sourceId: true, startSec: true, endSec: true },
      });
      if (chunk === null) {
        return {
          ok: false,
          chunkId,
          code: "CHUNK_MISSING",
          message: `Chunk ${chunkId} does not exist.`,
        };
      }

      const source = await deps.db.source.findUnique({
        where: { id: chunk.sourceId },
        select: { id: true, kind: true, url: true },
      });
      if (source === null) {
        return {
          ok: false,
          chunkId,
          code: "SOURCE_MISSING",
          message: `The source for chunk ${chunkId} does not exist.`,
        };
      }
      if (source.kind !== "TWITCH") {
        return {
          ok: false,
          chunkId,
          code: "NOT_TWITCH",
          message: "Chat replay is only available for Twitch VOD sources.",
        };
      }
      if (source.url === null || source.url.trim() === "") {
        return {
          ok: false,
          chunkId,
          code: "NOT_TWITCH",
          message: "This Twitch source has no canonical URL to read chat from.",
        };
      }
      if (!deps.registry.capabilities("TWITCH").chatReplay) {
        return {
          ok: false,
          chunkId,
          code: "CHAT_DISABLED",
          message:
            "Twitch chat replay is not configured, so this chunk has no chat evidence. " +
            "Media processing is unaffected.",
        };
      }

      let offsets: number[] | null;
      try {
        offsets = await deps.registry.fetchChat("TWITCH", {
          sourceId: source.id,
          sourceUrl: source.url,
          windows: [{ startSec: chunk.startSec, endSec: chunk.endSec }],
        });
      } catch (error) {
        return {
          ok: false,
          chunkId,
          code: "CHAT_UNAVAILABLE",
          message:
            "The chat replay request failed, so this chunk has no chat evidence. " +
            (error instanceof Error ? error.message : "Unknown error."),
        };
      }
      if (offsets === null) {
        return {
          ok: false,
          chunkId,
          code: "CHAT_UNAVAILABLE",
          message:
            "This VOD has no readable chat replay (deleted, restricted, or chat " +
            "disabled). The chunk continues without chat evidence.",
        };
      }

      const buckets = buildChatBuckets(offsets, {
        startSec: chunk.startSec,
        endSec: chunk.endSec,
      });

      // A silent VOD is not a failure: record zero evidence and report it.
      if (buckets.length === 0) {
        return {
          ok: true,
          chunkId,
          buckets,
          messageCount: 0,
          stored: false,
        };
      }

      const key = chatEvidenceKey(chunkId);
      const body = serializeChatEvidence({
        chunkId,
        sourceId: source.id,
        window: { startSec: chunk.startSec, endSec: chunk.endSec },
        buckets,
      });
      const bytes = Buffer.byteLength(body, "utf8");
      const sha256 = createHash("sha256").update(body).digest("hex");

      try {
        await deps.objects.writeText(key, body, "application/json");
      } catch (error) {
        return {
          ok: false,
          chunkId,
          code: "STORE_UNAVAILABLE",
          message:
            "The chat evidence object could not be stored. " +
            (error instanceof Error ? error.message : "Unknown storage error."),
        };
      }

      const existing = await deps.db.artifact.findFirst({
        where: { chunkId, kind: CHUNK_CHAT_KIND },
        select: { id: true },
      });
      if (existing === null) {
        await deps.db.artifact.create({
          data: {
            sourceId: source.id,
            chunkId,
            kind: CHUNK_CHAT_KIND,
            s3Key: key,
            bytes: BigInt(bytes),
            sha256,
          },
        });
      } else {
        await deps.db.artifact.update({
          where: { id: existing.id },
          data: { s3Key: key, bytes: BigInt(bytes), sha256 },
        });
      }

      return {
        ok: true,
        chunkId,
        buckets,
        messageCount: countMessages(buckets),
        stored: true,
      };
    },

    async loadChunkChat(chunkId: string): Promise<ChatBucket[] | null> {
      const stored = await loadStored(chunkId);
      if (stored === null) return null;
      return stored.buckets;
    },
  };
}
