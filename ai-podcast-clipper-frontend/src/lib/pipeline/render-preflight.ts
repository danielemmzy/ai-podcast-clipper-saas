/**
 * Render preflight (T-027).
 *
 * A render is the only stage that can consume an approval, so every reason it
 * might fail is checked *before* the queue is touched. The rule is simple: if
 * this returns `ok: false`, the approval is still `APPROVED` and the operator
 * can fix the environment and try again.
 *
 * Pure: measurements come in, a verdict comes out. The server service owns the
 * measuring (font lookup, tool lookup, free-space reading) and the queue store
 * owns the transition.
 */

import { preflightDisk } from "./disk.ts";
import type { DiskVerdict } from "./disk.ts";

export type RenderPreflightCode =
  | "SOURCE_UNSUPPORTED"
  | "SOURCE_ORIGINAL_MISSING"
  | "FONT_MISSING"
  | "FFMPEG_MISSING"
  | "FFPROBE_MISSING"
  | "DISK_UNMEASURABLE"
  | "DISK_SHORT";

export type RenderPreflightPhase = "enqueue" | "drain";

export interface RenderCheck {
  ok: boolean;
  message?: string;
}

export interface RenderEnvironment {
  font: RenderCheck;
  ffmpeg: RenderCheck;
  ffprobe: RenderCheck;
  /** `null` when the reading itself failed; see `diskError`. */
  freeBytes: number | null;
  diskError?: string;
}

export interface RenderSourceShape {
  kind: string;
  storageMode: string;
  originalKey: string | null;
}

export type RenderPreflightResult =
  | { ok: true }
  | { ok: false; code: RenderPreflightCode; message: string };

const APPROVAL_UNTOUCHED =
  " Nothing was queued and the approval was not consumed.";
const JOB_UNCLAIMED = " No job was claimed.";

function suffix(phase: RenderPreflightPhase): string {
  return phase === "enqueue" ? APPROVAL_UNTOUCHED : JOB_UNCLAIMED;
}

function fail(
  code: RenderPreflightCode,
  message: string,
  phase: RenderPreflightPhase,
): RenderPreflightResult {
  return { ok: false, code, message: `${message}${suffix(phase)}` };
}

export interface RenderPreflightInput {
  environment: RenderEnvironment;
  /** Omitted by a queue drain, which checks the environment only. */
  source?: RenderSourceShape;
  phase: RenderPreflightPhase;
}

/**
 * Check the environment in the order that is most useful to the operator:
 * a source that can never render is reported before a missing font, because
 * fixing the font would not make a URL source renderable (O-05).
 */
export function evaluateRenderPreflight(
  input: RenderPreflightInput,
): RenderPreflightResult {
  const { environment, source, phase } = input;

  if (source !== undefined) {
    if (source.kind !== "UPLOAD" || source.storageMode !== "PERSISTED_UPLOAD") {
      return fail(
        "SOURCE_UNSUPPORTED",
        `Source kind ${source.kind}/${source.storageMode} is a remote URL source. ` +
          "Rendering it needs yt-dlp section downloads, which are not approved yet (O-05). " +
          "Upload the file, or approve the yt-dlp download and retry.",
        phase,
      );
    }
    if (source.originalKey === null || source.originalKey.trim() === "") {
      return fail(
        "SOURCE_ORIGINAL_MISSING",
        "The stored source original is missing, so there is nothing to render. " +
          "Re-upload the file; the candidates cannot be rendered from metadata alone.",
        phase,
      );
    }
  }

  if (!environment.font.ok) {
    return fail(
      "FONT_MISSING",
      environment.font.message ??
        "The Anton caption font is missing. Add it to assets/fonts (O-03).",
      phase,
    );
  }
  if (!environment.ffmpeg.ok) {
    return fail(
      "FFMPEG_MISSING",
      environment.ffmpeg.message ?? "ffmpeg could not be found.",
      phase,
    );
  }
  if (!environment.ffprobe.ok) {
    return fail(
      "FFPROBE_MISSING",
      environment.ffprobe.message ?? "ffprobe could not be found.",
      phase,
    );
  }

  if (environment.freeBytes === null) {
    return fail(
      "DISK_UNMEASURABLE",
      environment.diskError ??
        "Free disk space could not be measured, so a render cannot be planned.",
      phase,
    );
  }

  const verdict: DiskVerdict = preflightDisk({
    stage: "render",
    freeBytes: environment.freeBytes,
  });
  if (!verdict.ok) {
    return fail("DISK_SHORT", verdict.message, phase);
  }

  return { ok: true };
}
