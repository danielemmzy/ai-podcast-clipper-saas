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
 * Fetching is opt-in: `createTwitchGqlChatFetcher` takes a Twitch GraphQL
 * Client-ID from the composition root (this module never reads env), and the
 * adapter claims `chatReplay` only when that fetcher is injected. Supplying the
 * Client-ID through an ignored local env file, and the redaction rules for the
 * one live verification run, are documented in `docs/TWITCH-CHAT-VERIFICATION.md`.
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

/* --------------------------------------------------------------- fetching */

/**
 * The seam the Twitch adapter uses. It returns the replay payload in the shape
 * `parseTwitchChatReplay` already understands, or `null` when chat is simply
 * not available. It never throws for an unavailable replay.
 */
export interface TwitchChatFetcher {
  fetchReplay(vodId: string): Promise<unknown>;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface TwitchGqlChatFetcherOptions {
  /** Twitch GraphQL Client-ID. Supplied by the composition root, never env. */
  clientId: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  maxPages?: number;
  maxComments?: number;
}

const TWITCH_GQL_URL = "https://gql.twitch.tv/gql";
const TWITCH_VOD_ID = /^\d{3,20}$/;

const TWITCH_COMMENTS_QUERY = `query VideoComments($videoID: ID!, $cursor: Cursor) {
  video(id: $videoID) {
    comments(first: 100, after: $cursor) {
      edges { node { contentOffsetSeconds } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

interface CommentsPage {
  offsets: number[];
  hasNextPage: boolean;
  endCursor: string | null;
}

function readCommentsPage(raw: unknown): CommentsPage | null {
  if (!isRecord(raw)) return null;
  const data = raw.data;
  if (!isRecord(data)) return null;
  const video = data.video;
  if (!isRecord(video)) return null;
  const comments = video.comments;
  if (!isRecord(comments)) return null;

  const edges = Array.isArray(comments.edges) ? comments.edges : [];
  const offsets: number[] = [];
  for (const edge of edges) {
    if (!isRecord(edge)) continue;
    const node = edge.node;
    if (!isRecord(node)) continue;
    const offset = node.contentOffsetSeconds;
    if (typeof offset === "number" && Number.isFinite(offset) && offset >= 0) {
      offsets.push(offset);
    }
  }

  const pageInfo = isRecord(comments.pageInfo) ? comments.pageInfo : {};
  const hasNextPage = pageInfo.hasNextPage === true;
  const endCursor =
    typeof pageInfo.endCursor === "string" && pageInfo.endCursor !== ""
      ? pageInfo.endCursor
      : null;

  return { offsets, hasNextPage, endCursor };
}

async function postWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch a Twitch VOD's chat replay through the public GraphQL endpoint. The
 * response is paginated and normalised to `{ comments: [{ content_offset_seconds }] }`
 * so the pure parser remains the only thing that decides what a message is.
 *
 * Any transport, auth or shape failure is reported as `null`: chat is evidence,
 * not a dependency, and a missing replay must not fail the media fetch.
 */
export function createTwitchGqlChatFetcher(
  options: TwitchGqlChatFetcherOptions,
): TwitchChatFetcher {
  const clientId = options.clientId.trim();
  if (clientId === "") {
    throw new Error("a Twitch client id is required for chat replay");
  }
  const fetchImpl =
    options.fetchImpl ??
    (globalThis.fetch as unknown as FetchLike | undefined);
  if (typeof fetchImpl !== "function") {
    throw new Error("no fetch implementation is available for Twitch chat");
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxPages = options.maxPages ?? 100;
  const maxComments = options.maxComments ?? 50_000;

  return {
    async fetchReplay(vodId: string): Promise<unknown> {
      if (!TWITCH_VOD_ID.test(vodId)) return null;

      const comments: Array<{ content_offset_seconds: number }> = [];
      let cursor: string | null = null;

      for (let page = 0; page < maxPages; page += 1) {
        let response: { ok: boolean; status: number; json(): Promise<unknown> };
        try {
          response = await postWithTimeout(
            fetchImpl,
            TWITCH_GQL_URL,
            {
              method: "POST",
              headers: {
                "Client-ID": clientId,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                query: TWITCH_COMMENTS_QUERY,
                variables: { videoID: vodId, cursor },
              }),
            },
            timeoutMs,
          );
        } catch {
          return null;
        }

        if (!response.ok) return null;

        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          return null;
        }

        const pageData = readCommentsPage(payload);
        if (pageData === null) return null;

        for (const offset of pageData.offsets) {
          comments.push({ content_offset_seconds: offset });
          if (comments.length >= maxComments) return { comments };
        }

        if (!pageData.hasNextPage || pageData.endCursor === null) {
          return { comments };
        }
        cursor = pageData.endCursor;
      }

      return { comments };
    },
  };
}
