/**
 * Twitch VOD adapter (T-013).
 *
 * Media probe, range planning and range fetching use the same yt-dlp boundary
 * as YouTube. Chat replay is a separate port: when a `TwitchChatFetcher` is
 * injected the adapter claims `chatReplay` and maps message offsets into the
 * half-open chunk windows; when it is absent or returns `null`, media ingestion
 * is unaffected (T-013's "chat is a signal, never a dependency" rule).
 */

import type { SourceAdapter } from "./types.ts";
import { createYtDlpAdapter, YTDLP_APPROVAL_NOTE } from "./ytdlp.ts";
import type { YtDlpAdapterOptions } from "./ytdlp.ts";

export const TWITCH_CHAT_UNAVAILABLE_REASON =
  "Twitch chat replay (T-013) needs an injected Client-ID fetcher; media ingestion does not depend on it";

export const TWITCH_UNAVAILABLE_REASON = `${YTDLP_APPROVAL_NOTE}; Twitch chat replay (T-013) needs an injected Client-ID fetcher`;

export function createTwitchAdapter(
  options: YtDlpAdapterOptions = {},
): SourceAdapter {
  return createYtDlpAdapter("TWITCH", {
    ...options,
    unavailableReason: TWITCH_UNAVAILABLE_REASON,
    chatUnavailableReason: TWITCH_CHAT_UNAVAILABLE_REASON,
  });
}

/** Production default: registered, but not installed (O-05). */
export const twitchAdapter: SourceAdapter = createTwitchAdapter();
