/**
 * The source-adapter contract (T-011).
 *
 * One interface for every way a source can enter the pipeline. Adding a
 * provider means adding a file in this directory and one line in the default
 * registry — nothing outside it needs to know the provider exists.
 *
 * Two rules shape the contract:
 *
 *  1. **Capabilities are declared, not assumed.** An adapter that cannot probe
 *     says so, and the registry refuses instead of calling a method that would
 *     throw later with a less useful error.
 *  2. **A range plan is data, not an action.** Planning says *how* the bytes
 *     would be obtained (`ranged-http` or `yt-dlp --download-sections`) and is
 *     pure. Fetching is a separate, later step (T-012/T-013) that the plan
 *     makes verifiable.
 *
 * Nothing here imports env, S3, Prisma or the network.
 */

import type { ProbeRequest, SourceKind, SourceMeta } from "../contracts.ts";

/* ------------------------------------------------------------- rejections */

export const SOURCE_REJECTION_CODES = [
  "LIVE",
  "PRIVATE",
  "DRM",
  "AUTH_REQUIRED",
  "UNKNOWN",
] as const;
export type SourceRejectionCode = (typeof SOURCE_REJECTION_CODES)[number];

/**
 * A source that was understood and deliberately refused. `code` is stable and
 * safe to show in the UI; `detail` is the explanation.
 */
export class SourceRejectedError extends Error {
  readonly code: SourceRejectionCode;
  readonly detail: string;

  constructor(code: SourceRejectionCode, detail: string) {
    super(`Source rejected (${code}): ${detail}`);
    this.name = "SourceRejectedError";
    this.code = code;
    this.detail = detail;
  }
}

export class UnsupportedSourceKindError extends Error {
  readonly kind: string;

  constructor(kind: string) {
    super(
      `No source adapter is registered for kind "${kind}". ` +
        "An unsupported source must be refused, never guessed at.",
    );
    this.name = "UnsupportedSourceKindError";
    this.kind = kind;
  }
}

export type AdapterCapability = "probe" | "range" | "chatReplay";

export class UnsupportedCapabilityError extends Error {
  readonly kind: SourceKind;
  readonly capability: AdapterCapability;
  readonly detail: string | undefined;

  constructor(
    kind: SourceKind,
    capability: AdapterCapability,
    detail?: string,
  ) {
    super(
      `The ${kind} adapter cannot ${capability}` +
        (detail === undefined ? "." : `: ${detail}`),
    );
    this.name = "UnsupportedCapabilityError";
    this.kind = kind;
    this.capability = capability;
    this.detail = detail;
  }
}

/** An adapter returned something that violates the contract it declares. */
export class AdapterContractError extends Error {
  readonly kind: SourceKind;
  readonly detail: string;

  constructor(kind: SourceKind, detail: string) {
    super(`The ${kind} adapter broke the source contract: ${detail}`);
    this.name = "AdapterContractError";
    this.kind = kind;
    this.detail = detail;
  }
}

/* ----------------------------------------------------------------- ranges */

export class RangeRequestError extends Error {
  constructor(message: string) {
    super(`Invalid range request: ${message}`);
    this.name = "RangeRequestError";
  }
}

export class RangeVerificationError extends Error {
  readonly expectedSec: number;
  readonly actualSec: number;
  readonly toleranceSec: number;

  constructor(expectedSec: number, actualSec: number, toleranceSec: number) {
    super(
      `Fetched segment is ${actualSec.toFixed(2)} s but ${expectedSec.toFixed(2)} s ` +
        `was requested (tolerance ±${toleranceSec} s)`,
    );
    this.name = "RangeVerificationError";
    this.expectedSec = expectedSec;
    this.actualSec = actualSec;
    this.toleranceSec = toleranceSec;
  }
}

/** The bytes exist, but they are not the mono 16 kHz audio ASR expects. */
export class AudioVerificationError extends Error {
  readonly channels: number;
  readonly sampleRateHz: number;
  readonly expectedChannels: number;
  readonly expectedSampleRateHz: number;

  constructor(
    channels: number,
    sampleRateHz: number,
    expectedChannels = 1,
    expectedSampleRateHz = 16_000,
  ) {
    super(
      `Fetched audio is ${channels} channel(s) at ${sampleRateHz} Hz; ` +
        `expected ${expectedChannels} channel(s) at ${expectedSampleRateHz} Hz`,
    );
    this.name = "AudioVerificationError";
    this.channels = channels;
    this.sampleRateHz = sampleRateHz;
    this.expectedChannels = expectedChannels;
    this.expectedSampleRateHz = expectedSampleRateHz;
  }
}

/* ------------------------------------------------------------ capabilities */

export interface AdapterCapabilities {
  /** Can return `SourceMeta` without downloading media. */
  probe: boolean;
  /** Can plan a ranged segment fetch. */
  range: boolean;
  /** Can supply chat replay for the same range. */
  chatReplay: boolean;
}

export interface SourceRangeRequest {
  sourceId: string;
  startSec: number;
  endSec: number;
  /** Total source duration. A range past the end is a bug, not a clamp. */
  durationSec: number;
  /**
   * Canonical source URL. Required by URL-based adapters, ignored by uploads.
   * It lives on the request because `planRange` is pure and must not read the
   * database to translate a source id into a locator.
   */
  sourceUrl?: string;
}

export type RangeMethod = "ranged-http" | "yt-dlp-sections";

/**
 * How a range *would* be fetched. `locator` is the object key for uploads and
 * the canonical URL for remote sources. `singleObject` is false when the
 * adapter expects more than one read (for example chat replay alongside media).
 */
export interface RangePlan {
  kind: SourceKind;
  method: RangeMethod;
  startSec: number;
  endSec: number;
  durationSec: number;
  locator: string;
  singleObject: boolean;
}

/* --------------------------------------------------------------- fetching */

export interface SourceFetchRequest extends SourceRangeRequest {
  /** Absolute path the fetched audio must be written to. */
  outputPath: string;
}

/** What a verified range fetch returns: the bytes and the proof they fit. */
export interface FetchedRange {
  audioPath: string;
  startSec: number;
  endSec: number;
  /** Measured duration of the file, not the requested duration. */
  durationSec: number;
  channels: number;
  sampleRateHz: number;
}

/* ------------------------------------------------------------------- chat */

export interface ChatWindow {
  startSec: number;
  endSec: number;
}

export interface SourceChatRequest {
  sourceId: string;
  /** Canonical source URL. Required by URL-based adapters. */
  sourceUrl?: string;
  /** Half-open windows (`[start, end)`) whose message counts are wanted. */
  windows: readonly ChatWindow[];
}

/* ---------------------------------------------------------------- adapter */

export interface SourceAdapter {
  readonly kind: SourceKind;
  readonly capabilities: AdapterCapabilities;
  /** Shown when a capability is refused, e.g. why yt-dlp is missing. */
  readonly unavailableReason?: string;

  /** Metadata only. Must not download media. */
  probe(request: ProbeRequest): Promise<SourceMeta>;

  /** Pure. Must not perform I/O. */
  planRange(request: SourceRangeRequest): RangePlan;

  /**
   * Fetch the planned range. Optional: an adapter may be able to plan a range
   * without being wired to a fetcher. The registry refuses rather than calling
   * a method that does not exist.
   */
  fetchRange?(request: SourceFetchRequest): Promise<FetchedRange>;

  /**
   * Chat replay counts per window, or `null` when the replay is unavailable.
   * Chat is evidence, never a dependency: `null` is a valid answer.
   */
  fetchChat?(request: SourceChatRequest): Promise<number[] | null>;
}

export interface SourceRegistry {
  /** Throws `UnsupportedSourceKindError` for an unregistered kind. */
  get(kind: SourceKind): SourceAdapter;
  capabilities(kind: SourceKind): AdapterCapabilities;
  kinds(): SourceKind[];
  /** Adapter probe + contract validation + availability refusal. */
  probe(request: ProbeRequest): Promise<SourceMeta>;
  /** Capability check + range validation + plan validation. */
  planRange(kind: SourceKind, request: SourceRangeRequest): RangePlan;
  /** Capability check + range validation + fetch + result validation. */
  fetchRange(kind: SourceKind, request: SourceFetchRequest): Promise<FetchedRange>;
  /** Capability check + window validation + optional chat counts. */
  fetchChat(kind: SourceKind, request: SourceChatRequest): Promise<number[] | null>;
}
