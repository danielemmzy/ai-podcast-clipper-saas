/**
 * YouTube adapter (T-012).
 *
 * Probe uses the injected `YtDlpRunner`; range planning is pure
 * `yt-dlp-sections` data; fetching uses the injected `YtDlpFetcher`. With
 * nothing injected the adapter is the same refusing adapter T-011 shipped, so
 * URL ingestion stays visibly disabled until the composition root wires the
 * installed O-05 binary and its FFmpeg directory.
 *
 * Nothing outside this directory changes when a real runner/fetcher is supplied.
 */

import type { SourceAdapter } from "./types.ts";
import { createYtDlpAdapter, YTDLP_APPROVAL_NOTE } from "./ytdlp.ts";
import type { YtDlpAdapterOptions } from "./ytdlp.ts";

export { YTDLP_APPROVAL_NOTE };

export function createYouTubeAdapter(
  options: YtDlpAdapterOptions = {},
): SourceAdapter {
  return createYtDlpAdapter("YOUTUBE", {
    ...options,
    unavailableReason: YTDLP_APPROVAL_NOTE,
  });
}

/** Production default: registered, but not installed (O-05). */
export const youtubeAdapter: SourceAdapter = createYouTubeAdapter();
