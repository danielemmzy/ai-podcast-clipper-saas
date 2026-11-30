/**
 * YouTube adapter (T-012).
 *
 * The probe path is implemented against the injected `YtDlpRunner`; the range
 * plan is pure `yt-dlp-sections` data. With no runner the adapter is the same
 * refusing adapter T-011 shipped, so URL ingestion stays visibly disabled
 * until O-05 is approved and a runner is wired in.
 *
 * Nothing outside this directory changes when a real runner is supplied.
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
