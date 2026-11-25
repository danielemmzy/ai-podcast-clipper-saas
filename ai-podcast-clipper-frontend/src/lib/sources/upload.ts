/**
 * Uploaded-source adapter (T-014's storage half).
 *
 * An upload is already in B2 under a deterministic key, so there is nothing to
 * probe over the network: the backend HEADs the object during confirmation and
 * the pipeline later reads ranges with a signed GET. The adapter therefore
 * declares `probe: false` rather than pretending it can inspect a remote URL.
 *
 * The key is derived from the source id, not stored in a column: one object per
 * source, one source per object. That makes a retry idempotent — the same
 * presigned PUT target, the same HEAD target.
 */

import type { ProbeRequest, SourceMeta } from "../contracts.ts";
import { assertRangeRequest } from "./base.ts";
import { RangeRequestError, UnsupportedCapabilityError } from "./types.ts";
import type { RangePlan, SourceAdapter, SourceRangeRequest } from "./types.ts";

export const SOURCE_ORIGINAL_PREFIX = "sources";

/** cuid-shaped ids only: the value becomes an object key. */
const SAFE_SOURCE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function sourceOriginalKey(sourceId: string): string {
  if (!SAFE_SOURCE_ID.test(sourceId)) {
    throw new RangeRequestError(
      `source id is not safe for an object key: ${JSON.stringify(sourceId)}`,
    );
  }
  return `${SOURCE_ORIGINAL_PREFIX}/${sourceId}/original`;
}

export function createUploadAdapter(): SourceAdapter {
  return {
    kind: "UPLOAD",
    capabilities: { probe: false, range: true, chatReplay: false },
    unavailableReason:
      "an uploaded object is verified by the backend with HEAD, not probed remotely",

    async probe(_request: ProbeRequest): Promise<SourceMeta> {
      throw new UnsupportedCapabilityError(
        "UPLOAD",
        "probe",
        "call the upload confirmation action instead; it HEADs the object and writes the source metadata",
      );
    },

    planRange(request: SourceRangeRequest): RangePlan {
      assertRangeRequest(request);
      return {
        kind: "UPLOAD",
        method: "ranged-http",
        startSec: request.startSec,
        endSec: request.endSec,
        durationSec: request.durationSec,
        locator: sourceOriginalKey(request.sourceId),
        singleObject: true,
      };
    },
  };
}
