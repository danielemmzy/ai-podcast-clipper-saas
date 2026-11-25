/**
 * Twitch adapter (T-013 is not started).
 *
 * Same honesty as YouTube: the kind is registered, the capability is not
 * installed, and the refusal names the operator action. Chat replay is a
 * separate capability so a media-only implementation cannot silently claim it.
 */

import type { ProbeRequest, SourceMeta } from "../contracts.ts";
import { UnsupportedCapabilityError } from "./types.ts";
import type { RangePlan, SourceAdapter, SourceRangeRequest } from "./types.ts";
import { YTDLP_APPROVAL_NOTE } from "./youtube.ts";

export const TWITCH_UNAVAILABLE_REASON = `${YTDLP_APPROVAL_NOTE}; Twitch chat replay lands with T-013`;

export const twitchAdapter: SourceAdapter = {
  kind: "TWITCH",
  capabilities: { probe: false, range: false, chatReplay: false },
  unavailableReason: TWITCH_UNAVAILABLE_REASON,

  async probe(_request: ProbeRequest): Promise<SourceMeta> {
    throw new UnsupportedCapabilityError(
      "TWITCH",
      "probe",
      TWITCH_UNAVAILABLE_REASON,
    );
  },

  planRange(_request: SourceRangeRequest): RangePlan {
    throw new UnsupportedCapabilityError(
      "TWITCH",
      "range",
      TWITCH_UNAVAILABLE_REASON,
    );
  },
};
