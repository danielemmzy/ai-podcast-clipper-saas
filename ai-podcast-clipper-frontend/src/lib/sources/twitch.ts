/**
 * Twitch VOD adapter (T-013).
 *
 * Media probe and range planning use the same yt-dlp boundary as YouTube.
 * Chat replay is a separate signal: the pure parser lives in `twitch-chat.ts`,
 * but the adapter deliberately does not claim `chatReplay` until a fetch port
 * exists and the scan path can accept a missing replay (T-013's "chat is a
 * signal, never a dependency" rule).
 */

import type { SourceAdapter } from "./types.ts";
import { createYtDlpAdapter, YTDLP_APPROVAL_NOTE } from "./ytdlp.ts";
import type { YtDlpAdapterOptions } from "./ytdlp.ts";

export const TWITCH_CHAT_UNAVAILABLE_REASON =
  "Twitch chat replay is not wired into the scan path yet; media ingestion does not depend on it";

export const TWITCH_UNAVAILABLE_REASON = `${YTDLP_APPROVAL_NOTE}; Twitch chat replay lands with T-013`;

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
