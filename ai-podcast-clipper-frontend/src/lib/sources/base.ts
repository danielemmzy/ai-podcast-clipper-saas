/**
 * Shared adapter helpers (T-011).
 *
 * The registry owns the contract; this module owns the arithmetic. Keeping
 * range checks here means every provider gets the same boundaries and the same
 * ±2 s verification, instead of each adapter inventing its own tolerance.
 */

import type { SourceKind, SourceMeta } from "../contracts.ts";
import {
  AdapterContractError,
  AudioVerificationError,
  RangeRequestError,
  RangeVerificationError,
  SourceRejectedError,
} from "./types.ts";
import type {
  ChatWindow,
  FetchedRange,
  RangePlan,
  SourceChatRequest,
  SourceFetchRequest,
  SourceRangeRequest,
  SourceRejectionCode,
} from "./types.ts";

/** Matches the segment tolerance used by `assertSegmentProof`. */
export const RANGE_TOLERANCE_SEC = 2;

/** A tiny epsilon so `endSec === durationSec` is allowed. */
const EPSILON = 1e-6;

export function assertRangeRequest(request: SourceRangeRequest): void {
  const { sourceId, startSec, endSec, durationSec } = request;

  if (typeof sourceId !== "string" || sourceId.trim() === "") {
    throw new RangeRequestError("sourceId is empty");
  }
  if (!Number.isFinite(startSec) || startSec < 0) {
    throw new RangeRequestError(
      `startSec must be finite and >= 0, got ${startSec}`,
    );
  }
  if (!Number.isFinite(endSec) || endSec <= startSec) {
    throw new RangeRequestError(
      `endSec (${endSec}) must be greater than startSec (${startSec})`,
    );
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new RangeRequestError(
      `durationSec must be finite and > 0, got ${durationSec}`,
    );
  }
  if (endSec > durationSec + EPSILON) {
    throw new RangeRequestError(
      `range ${startSec}-${endSec} ends past the source duration (${durationSec})`,
    );
  }
}

/** A plan must describe the range that was asked for, not a nearby one. */
export function assertRangePlanMatches(
  plan: RangePlan,
  kind: SourceKind,
  request: SourceRangeRequest,
): void {
  if (plan.kind !== kind) {
    throw new AdapterContractError(
      kind,
      `planned a ${plan.kind} range for a ${kind} source`,
    );
  }
  if (Math.abs(plan.startSec - request.startSec) > EPSILON) {
    throw new AdapterContractError(
      kind,
      `planned start ${plan.startSec} for a request at ${request.startSec}`,
    );
  }
  if (Math.abs(plan.endSec - request.endSec) > EPSILON) {
    throw new AdapterContractError(
      kind,
      `planned end ${plan.endSec} for a request at ${request.endSec}`,
    );
  }
  if (!Number.isFinite(plan.durationSec) || plan.durationSec < plan.endSec) {
    throw new AdapterContractError(
      kind,
      `planned duration ${plan.durationSec} does not cover end ${plan.endSec}`,
    );
  }
  if (plan.locator.trim() === "") {
    throw new AdapterContractError(kind, "planned an empty locator");
  }
  if (typeof plan.singleObject !== "boolean") {
    throw new AdapterContractError(kind, "singleObject must be a boolean");
  }
}

/**
 * The ±2 s check a fetched segment must pass before its bytes are trusted.
 * A short fragment would otherwise produce a confident transcript of the wrong
 * audio, which is worse than a loud failure.
 */
export function assertFetchedRangeDuration(
  expectedSec: number,
  actualSec: number,
  toleranceSec: number = RANGE_TOLERANCE_SEC,
): void {
  if (!Number.isFinite(expectedSec) || expectedSec <= 0) {
    throw new RangeRequestError(
      `expected duration must be > 0, got ${expectedSec}`,
    );
  }
  if (!Number.isFinite(actualSec) || actualSec <= 0) {
    throw new RangeVerificationError(expectedSec, actualSec, toleranceSec);
  }
  if (Math.abs(actualSec - expectedSec) > toleranceSec) {
    throw new RangeVerificationError(expectedSec, actualSec, toleranceSec);
  }
}

/** `null` means available. */
export function classifySource(meta: SourceMeta): SourceRejectionCode | null {
  if (meta.isLive) return "LIVE";
  if (meta.hasDrm) return "DRM";
  if (meta.isPrivate) return "PRIVATE";
  if (meta.requiresAuth) return "AUTH_REQUIRED";
  return null;
}

const REJECTION_DETAIL: Record<
  Exclude<SourceRejectionCode, "UNKNOWN">,
  string
> = {
  LIVE: "this is an active livestream; wait until a VOD exists",
  PRIVATE: "the source is not publicly accessible",
  DRM: "DRM-protected content is never processed",
  AUTH_REQUIRED: "subscriber-only or login-gated content is out of scope",
};

/**
 * Refuse before a byte is fetched. There is deliberately no override: the
 * pipeline is for public, non-DRM sources only.
 */
export function assertSourceAvailable(meta: SourceMeta): void {
  const code = classifySource(meta);
  if (code === null) return;
  const detail =
    code === "UNKNOWN"
      ? "the source failed availability checks"
      : REJECTION_DETAIL[code];
  throw new SourceRejectedError(code, detail);
}

export function assertMetaKind(meta: SourceMeta, kind: SourceKind): void {
  if (meta.kind !== kind) {
    throw new AdapterContractError(kind, `returned metadata for ${meta.kind}`);
  }
}

/**
 * Re-validate a fetched range at the registry boundary. The adapter already
 * checked the bytes; this stops a future adapter from smuggling a stereo or
 * wrong-length segment past the contract by returning it directly.
 */
export function assertFetchedRange(
  kind: SourceKind,
  result: FetchedRange,
  request: SourceFetchRequest,
): void {
  if (typeof result.audioPath !== "string" || result.audioPath.trim() === "") {
    throw new AdapterContractError(kind, "fetched range has no audio path");
  }
  if (Math.abs(result.startSec - request.startSec) > EPSILON) {
    throw new AdapterContractError(
      kind,
      `fetched start ${result.startSec} for a request at ${request.startSec}`,
    );
  }
  if (Math.abs(result.endSec - request.endSec) > EPSILON) {
    throw new AdapterContractError(
      kind,
      `fetched end ${result.endSec} for a request at ${request.endSec}`,
    );
  }

  assertFetchedRangeDuration(request.endSec - request.startSec, result.durationSec);

  if (result.channels !== 1 || result.sampleRateHz !== 16_000) {
    throw new AudioVerificationError(result.channels, result.sampleRateHz);
  }
}

/** Chat windows are half-open and must be well formed before a fetch runs. */
export function assertChatRequest(request: SourceChatRequest): void {
  if (typeof request.sourceId !== "string" || request.sourceId.trim() === "") {
    throw new RangeRequestError("sourceId is empty");
  }
  if (!Array.isArray(request.windows) || request.windows.length === 0) {
    throw new RangeRequestError("chat windows must be a non-empty array");
  }
  const windows: readonly ChatWindow[] = request.windows;
  for (let index = 0; index < windows.length; index += 1) {
    const window = windows[index];
    if (window === undefined) continue;
    if (!Number.isFinite(window.startSec) || window.startSec < 0) {
      throw new RangeRequestError(
        `chat window ${index} start must be finite and >= 0, got ${window.startSec}`,
      );
    }
    if (!Number.isFinite(window.endSec) || window.endSec <= window.startSec) {
      throw new RangeRequestError(
        `chat window ${index} end (${window.endSec}) must be greater than start (${window.startSec})`,
      );
    }
  }
}
