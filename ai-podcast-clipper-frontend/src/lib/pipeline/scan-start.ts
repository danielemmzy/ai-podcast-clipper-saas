/**
 * Whether an operator may start (or restart) a source scan.
 *
 * `produceSource` only accepts a READY (or already SCANNING) source and refuses
 * a source without a duration. The `startSourceScan` action therefore answers
 * the same questions up front and returns a typed refusal the UI can show,
 * instead of emitting an event the producer will silently refuse.
 *
 * It also says whether an upload still needs its remote duration measured: a
 * confirmed upload keeps `durationSec` null because the browser never probed
 * the file, and the layout cannot be built without it. The action probes once
 * and the answer is persisted, so this is `true` only on the first start.
 *
 * Pure: no Prisma, no S3, no FFmpeg.
 */

export interface ScanStartSource {
  /** Prisma `SourceStatus`. */
  status: string;
  /** Prisma `SourceKind`: UPLOAD | YOUTUBE | TWITCH. */
  kind: string;
  durationSec: number | null;
  /** A `source-original` artifact exists. Only meaningful for UPLOAD. */
  hasOriginal: boolean;
}

export type ScanStartRefusalCode =
  | "UNSUPPORTED_KIND"
  | "SOURCE_NOT_READY"
  | "SOURCE_ORIGINAL_MISSING"
  | "SOURCE_ALREADY_SCANNED"
  | "SOURCE_PAUSED"
  | "SOURCE_BUSY";

export type ScanStartDecision =
  | {
      kind: "start";
      /** The upload still needs its duration measured before layout. */
      needsProbe: boolean;
      /** A FAILED source is reset to READY before the event is emitted. */
      restartFromFailed: boolean;
    }
  | { kind: "noop"; message: string }
  | { kind: "refuse"; code: ScanStartRefusalCode; message: string };

const SUPPORTED_KINDS = new Set(["UPLOAD", "YOUTUBE", "TWITCH"]);

function hasUsableDuration(durationSec: number | null): boolean {
  return (
    durationSec !== null && Number.isFinite(durationSec) && durationSec > 0
  );
}

export function decideScanStart(source: ScanStartSource): ScanStartDecision {
  if (!SUPPORTED_KINDS.has(source.kind)) {
    return {
      kind: "refuse",
      code: "UNSUPPORTED_KIND",
      message: `A ${source.kind} source cannot be scanned here.`,
    };
  }

  // A second click while the producer is already working is not an error: the
  // producer is idempotent, but re-emitting a redundant event is noise, so the
  // UI is told the scan is already under way.
  if (source.status === "SCANNING") {
    return {
      kind: "noop",
      message: "This source is already scanning. Its sections fill in as chunks complete.",
    };
  }

  if (source.status === "RENDERING") {
    return {
      kind: "refuse",
      code: "SOURCE_BUSY",
      message: "A clip from this source is rendering. Wait for it to finish.",
    };
  }

  if (source.status === "REVIEW" || source.status === "DONE") {
    return {
      kind: "refuse",
      code: "SOURCE_ALREADY_SCANNED",
      message:
        "This source has already been scanned. Re-rank the stored evidence or add a new source; scanning it again would re-run paid work.",
    };
  }

  if (source.status === "PAUSED_QUOTA" || source.status === "PAUSED_APPROVAL") {
    return {
      kind: "refuse",
      code: "SOURCE_PAUSED",
      message:
        "Scanning is paused and must be resumed from where it stopped, which is a separate step. Fix the cause (quota reset or approval) before resuming.",
    };
  }

  if (source.status !== "READY" && source.status !== "FAILED") {
    // CREATED / PROBING: the upload has not been verified yet.
    return {
      kind: "refuse",
      code: "SOURCE_NOT_READY",
      message:
        "The upload is not finished yet. Wait for it to be verified before starting the scan.",
    };
  }

  // READY and FAILED both need a real object to fetch. A URL source is re-fetched
  // remotely, so only an upload requires the stored original.
  if (source.kind === "UPLOAD" && !source.hasOriginal) {
    return {
      kind: "refuse",
      code: "SOURCE_ORIGINAL_MISSING",
      message:
        "The uploaded file is missing from storage, so there is nothing to scan. Upload the recording again.",
    };
  }

  return {
    kind: "start",
    needsProbe: !hasUsableDuration(source.durationSec),
    restartFromFailed: source.status === "FAILED",
  };
}
