/**
 * Twitch chat replay as evidence (T-013's chat half).
 *
 * Chat is a signal, never a dependency: a missing or malformed replay must not
 * fail a chunk. This module is therefore deliberately forgiving per comment
 * and returns `null` only when the payload as a whole is unusable.
 *
 * The parser reads Twitch's VOD-replay shape (`{ comments: [...] }` or a bare
 * array) and the one field the pipeline needs: `content_offset_seconds`, which
 * is already relative to the VOD start. Messages are counted per chunk window,
 * matching the `{ atSec, count }` buckets `ChunkObservations` consumes.
 *
 * It does not fetch. The replay request needs a Twitch client id and is part of
 * the scan path (T-015/T-020); until then the Twitch adapter does not claim
 * `chatReplay`.
 */

export interface ChatReplayWindow {
  startSec: number;
  endSec: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertWindow(window: ChatReplayWindow, index: number): void {
  if (!Number.isFinite(window.startSec) || window.startSec < 0) {
    throw new RangeError(
      `chat window ${index} start must be finite and >= 0, got ${window.startSec}`,
    );
  }
  if (!Number.isFinite(window.endSec) || window.endSec <= window.startSec) {
    throw new RangeError(
      `chat window ${index} end (${window.endSec}) must be greater than start (${window.startSec})`,
    );
  }
}

/**
 * Extract valid message offsets in ascending order, or `null` when the payload
 * is not a replay at all. A payload with an empty `comments` array is a silent
 * chat, not a failure.
 */
export function parseTwitchChatReplay(raw: unknown): number[] | null {
  let comments: unknown[];
  if (Array.isArray(raw)) {
    comments = raw;
  } else if (isRecord(raw) && Array.isArray(raw.comments)) {
    comments = raw.comments;
  } else {
    return null;
  }

  const offsets: number[] = [];
  for (const comment of comments) {
    if (!isRecord(comment)) continue;
    const offset = comment.content_offset_seconds;
    if (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0) {
      continue;
    }
    offsets.push(offset);
  }

  offsets.sort((left, right) => left - right);
  return offsets;
}

/**
 * Count messages in each window. Windows are half-open (`[start, end)`), so a
 * message exactly on a boundary belongs to the later chunk. Windows may
 * overlap: the same message is then evidence for both chunks, which is what the
 * pipeline's 30 s overlap wants.
 */
export function countChatByWindow(
  raw: unknown,
  windows: readonly ChatReplayWindow[],
): number[] | null {
  windows.forEach(assertWindow);
  const offsets = parseTwitchChatReplay(raw);
  if (offsets === null) return null;

  const counts = windows.map(() => 0);
  for (const offset of offsets) {
    for (let index = 0; index < windows.length; index += 1) {
      const window = windows[index];
      if (window === undefined) continue;
      if (offset >= window.startSec && offset < window.endSec) {
        counts[index] = (counts[index] ?? 0) + 1;
      }
    }
  }
  return counts;
}
