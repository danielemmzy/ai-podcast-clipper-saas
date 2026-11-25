/**
 * The offline fixture adapter (T-011).
 *
 * Deterministic by construction: no clock, no randomness, no I/O. Tests and
 * local UI work use it to exercise the full registry path without yt-dlp, B2 or
 * Modal. It can also *be* unavailable, so the typed rejection path is testable
 * with the same adapter rather than a hand-built `SourceMeta`.
 */

import type { ProbeRequest, SourceKind, SourceMeta } from "../contracts.ts";
import { assertRangeRequest } from "./base.ts";
import type {
  AdapterCapabilities,
  RangePlan,
  SourceAdapter,
  SourceRangeRequest,
} from "./types.ts";

export interface FixtureAdapterOptions {
  kind?: SourceKind;
  /** Merged over the deterministic defaults. */
  meta?: Partial<SourceMeta>;
  capabilities?: Partial<AdapterCapabilities>;
  /** Override the planned locator, for asserting plan propagation. */
  locator?: string;
}

export const FIXTURE_META: Omit<SourceMeta, "kind"> = {
  providerId: "fixture-0001",
  title: "Fixture source (synthetic)",
  durationSec: 90,
  width: 640,
  height: 360,
  fps: 30,
  sizeBytes: 4_000_000,
  isLive: false,
  isPrivate: false,
  requiresAuth: false,
  hasDrm: false,
};

export function createFixtureAdapter(
  options: FixtureAdapterOptions = {},
): SourceAdapter {
  const kind = options.kind ?? "UPLOAD";
  const capabilities: AdapterCapabilities = {
    probe: true,
    range: true,
    chatReplay: false,
    ...options.capabilities,
  };

  return {
    kind,
    capabilities,

    async probe(request: ProbeRequest): Promise<SourceMeta> {
      if (request.kind !== kind) {
        // The registry checks this too; failing here makes the fixture's own
        // contract obvious when it is used directly in a test.
        throw new Error(`fixture for ${kind} asked to probe ${request.kind}`);
      }
      return {
        ...FIXTURE_META,
        ...options.meta,
        kind,
      };
    },

    planRange(request: SourceRangeRequest): RangePlan {
      assertRangeRequest(request);
      return {
        kind,
        method: "ranged-http",
        startSec: request.startSec,
        endSec: request.endSec,
        durationSec: request.durationSec,
        locator:
          options.locator ??
          `fixture://${request.sourceId}/${request.startSec}-${request.endSec}`,
        singleObject: true,
      };
    },
  };
}
