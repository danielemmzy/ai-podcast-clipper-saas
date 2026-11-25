/**
 * YouTube and Twitch adapters (T-012/T-013 are not started).
 *
 * They exist now so the registry can answer honestly: these kinds are known,
 * but the capability is not installed. `probe` and `planRange` both refuse with
 * `UnsupportedCapabilityError` carrying the operator action (O-05), instead of
 * a network error that looks like a bug.
 *
 * When yt-dlp is approved and pinned, these modules gain a real probe and a
 * `yt-dlp-sections` plan; nothing outside this directory changes.
 */

import type { ProbeRequest, SourceMeta, SourceKind } from "../contracts.ts";
import { UnsupportedCapabilityError } from "./types.ts";
import type { RangePlan, SourceAdapter, SourceRangeRequest } from "./types.ts";

export const YTDLP_APPROVAL_NOTE =
  "yt-dlp is not installed; approve O-05 before enabling URL ingestion";

function createUnconfiguredAdapter(
  kind: SourceKind,
  reason: string,
): SourceAdapter {
  return {
    kind,
    capabilities: { probe: false, range: false, chatReplay: false },
    unavailableReason: reason,

    async probe(_request: ProbeRequest): Promise<SourceMeta> {
      throw new UnsupportedCapabilityError(kind, "probe", reason);
    },

    planRange(_request: SourceRangeRequest): RangePlan {
      throw new UnsupportedCapabilityError(kind, "range", reason);
    },
  };
}

export const youtubeAdapter: SourceAdapter = createUnconfiguredAdapter(
  "YOUTUBE",
  YTDLP_APPROVAL_NOTE,
);
