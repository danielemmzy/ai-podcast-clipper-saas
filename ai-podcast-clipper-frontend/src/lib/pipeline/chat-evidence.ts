/**
 * Twitch chat replay -> `ChunkObservations.chat` (T-013).
 *
 * Chat is evidence, never a dependency. The fetcher in
 * `lib/sources/twitch-chat.ts` already turns the public GraphQL replay into
 * offsets, and the worker already validates chat buckets inside the chunk
 * window. What was missing is the bridge between them: deciding which messages
 * belong to this chunk and turning them into the buckets the drafting signals
 * read.
 *
 * Two properties matter more than precision:
 *
 *  - **Global alignment.** Buckets are anchored to `n * bucketSec` from the
 *    start of the *source*, not the chunk, so a 30 s overlap produces the same
 *    instants in both neighbouring chunks instead of two shifted series.
 *  - **Never outside the window.** The worker rejects a bucket outside
 *    `[startSec, endSec)`, and `signals.ts` re-asserts it at drafting time. A
 *    partial bucket at the head of a non-aligned window is therefore clamped to
 *    the window start rather than dropped, so a short chunk still sees its
 *    first messages.
 *
 * Pure: offsets and an observation object in, an observation object out.
 */

import type { ChatBucket, ChunkObservations } from "../contracts.ts";

/** Bucket width in seconds. Five is the width the renderer's chat graph assumes. */
export const CHAT_BUCKET_SEC = 5;

/** Matches the worker's own cap, so a merge can never produce an invalid object. */
export const MAX_CHAT_BUCKETS = 50_000;

export interface ChatWindow {
  startSec: number;
  endSec: number;
}

/** The B2 key a chunk's chat evidence is stored under. */
export function chatEvidenceKey(chunkId: string): string {
  if (chunkId.trim() === "") {
    throw new Error("chat evidence needs a chunk id");
  }
  return `chunks/${chunkId}/chat.json`;
}

/**
 * Count message offsets into globally aligned buckets clipped to the window.
 *
 * Messages outside the half-open window are ignored, so passing the whole replay
 * is safe. Buckets with no messages are omitted: a gap in chat is the absence of
 * a row, not a zero, which keeps the object small for a quiet VOD.
 */
export function buildChatBuckets(
  offsets: readonly number[],
  window: ChatWindow,
  bucketSec: number = CHAT_BUCKET_SEC,
): ChatBucket[] {
  if (!Number.isFinite(window.startSec) || window.startSec < 0) {
    throw new Error(`chat window start must be finite and >= 0`);
  }
  if (!Number.isFinite(window.endSec) || window.endSec <= window.startSec) {
    throw new Error(
      `chat window end (${window.endSec}) must be greater than start (${window.startSec})`,
    );
  }
  if (!Number.isFinite(bucketSec) || bucketSec <= 0) {
    throw new Error("chat bucket width must be a positive number of seconds");
  }

  const counts = new Map<number, number>();
  for (const offset of offsets) {
    if (!Number.isFinite(offset) || offset < 0) continue;
    if (offset < window.startSec || offset >= window.endSec) continue;
    const aligned = Math.floor(offset / bucketSec) * bucketSec;
    const atSec = Math.max(aligned, window.startSec);
    counts.set(atSec, (counts.get(atSec) ?? 0) + 1);
  }

  return [...counts.entries()]
    .map(([atSec, count]) => ({ atSec, count }))
    .sort((left, right) => left.atSec - right.atSec)
    .slice(0, MAX_CHAT_BUCKETS);
}

/**
 * Return `observations` with the measured chat series attached.
 *
 * The fetched replay is authoritative for the chunk, so it **replaces** any
 * stored chat rather than adding to it: re-running this must not double every
 * count. An empty result removes the field, because a VOD with chat disabled is
 * silent, not "chat with zero density".
 */
export function withChatEvidence(
  observations: ChunkObservations,
  buckets: readonly ChatBucket[],
): ChunkObservations {
  if (buckets.length === 0) {
    const cleared: ChunkObservations = { ...observations };
    delete cleared.chat;
    return cleared;
  }
  return { ...observations, chat: [...buckets] };
}

/** True when the object carries a non-empty chat series. */
export function hasChatEvidence(observations: ChunkObservations): boolean {
  return (observations.chat?.length ?? 0) > 0;
}

/** Deterministic JSON for storage: key order fixed, buckets already sorted. */
export function serializeChatEvidence(input: {
  chunkId: string;
  sourceId: string;
  window: ChatWindow;
  buckets: readonly ChatBucket[];
}): string {
  return JSON.stringify({
    chunkId: input.chunkId,
    sourceId: input.sourceId,
    startSec: input.window.startSec,
    endSec: input.window.endSec,
    bucketSec: CHAT_BUCKET_SEC,
    chat: input.buckets.map((bucket) => ({
      atSec: bucket.atSec,
      count: bucket.count,
    })),
  });
}
