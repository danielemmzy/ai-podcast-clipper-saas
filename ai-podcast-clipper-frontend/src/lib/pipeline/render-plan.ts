/**
 * The render plan: everything decided before FFmpeg is spawned.
 *
 * Pure by design. It takes paths, an interval and a caption file, and returns
 * an argv array. No `child_process`, no filesystem, no `process.env` — so the
 * expensive decisions (crop policy, codec settings, duration limits) can be
 * asserted in a test that never launches an encoder.
 *
 * Two rules matter more than the rest:
 *
 *  - the argv array is passed to `spawn` without a shell, so a path containing
 *    spaces or `&` can never be reinterpreted as syntax;
 *  - the crop is deterministic. Scale to cover, centre-crop. No letterboxing,
 *    no stretching, no per-source special cases.
 */

import type { RenderRequest } from "../contracts.ts";

/** The renderer's ceiling. Approval (T-025) enforces the 20 s floor. */
export const MAX_RENDER_SEC = 45;

/** Output duration must land within this many seconds of the plan. */
export const RENDER_DURATION_TOLERANCE_SEC = 0.2;

export const RENDER_TARGET = {
  width: 1080,
  height: 1920,
  videoCodec: "libx264",
  profile: "high",
  level: "4.1",
  pixelFormat: "yuv420p",
  preset: "medium",
  crf: 20,
  audioCodec: "aac",
  audioBitrate: "128k",
  audioChannels: 2,
  audioSampleRate: 48_000,
  fastStart: true,
} as const;

export class RenderPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RenderPlanError";
  }
}

export interface RenderPlanInput {
  /** Absolute path to the downloaded source segment. */
  sourcePath: string;
  /** Absolute path for the .mp4. */
  outputPath: string;
  startSec: number;
  endSec: number;
  width?: number;
  height?: number;
  /**
   * Absolute path to an .ass file whose event timings are already relative to
   * `startSec` (i.e. the clip begins at 00:00:00.00).
   */
  captionsPath?: string | null;
  /** Directory FFmpeg hands to libass for `fontconfig`-free font lookup. */
  fontsDir?: string | null;
}

export interface RenderPlan {
  args: string[];
  durationSec: number;
  width: number;
  height: number;
}

/**
 * FFmpeg's filtergraph parser has its own quoting rules, independent of the
 * shell we are not using. Colons separate options, so a Windows drive letter
 * must be escaped; backslashes are normalised to forward slashes first because
 * an escaped backslash inside a filter value is a frequent source of
 * "No such file" errors.
 */
export function escapeFilterValue(value: string): string {
  return value.replace(/\\/g, "/").replace(/([:'\[\],;])/g, "\\$1");
}

function assertEvenDimension(label: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RenderPlanError(`${label} must be a positive integer, got ${value}`);
  }
  if (value % 2 !== 0) {
    // yuv420p subsamples chroma by two; an odd dimension makes libx264 refuse.
    throw new RenderPlanError(
      `${label} must be even for ${RENDER_TARGET.pixelFormat}, got ${value}`,
    );
  }
}

/**
 * Build the argv for one clip. The interval is clipped *before* the input
 * (`-ss` on the left of `-i`) and the output length is pinned with `-t`, which
 * is both fast and frame-accurate when re-encoding.
 */
export function planRender(input: RenderPlanInput): RenderPlan {
  const { startSec, endSec } = input;

  if (!Number.isFinite(startSec) || startSec < 0) {
    throw new RenderPlanError(`startSec must be >= 0, got ${startSec}`);
  }
  if (!Number.isFinite(endSec) || endSec <= startSec) {
    throw new RenderPlanError(
      `endSec must be greater than startSec, got ${startSec} -> ${endSec}`,
    );
  }

  const durationSec = roundMs(endSec - startSec);
  if (durationSec > MAX_RENDER_SEC + 1e-9) {
    throw new RenderPlanError(
      `clip is ${durationSec.toFixed(3)} s; the renderer refuses anything over ${MAX_RENDER_SEC} s`,
    );
  }

  const width = input.width ?? RENDER_TARGET.width;
  const height = input.height ?? RENDER_TARGET.height;
  assertEvenDimension("width", width);
  assertEvenDimension("height", height);

  // Cover the frame, then centre-crop. `increase` guarantees no black bars and
  // no distortion; both are deterministic for a given source aspect.
  const filters = [
    `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos`,
    `crop=${width}:${height}`,
  ];

  if (input.captionsPath !== undefined && input.captionsPath !== null) {
    const parts = [`filename=${escapeFilterValue(input.captionsPath)}`];
    if (input.fontsDir !== undefined && input.fontsDir !== null) {
      parts.push(`fontsdir=${escapeFilterValue(input.fontsDir)}`);
    }
    filters.push(`subtitles=${parts.join(":")}`);
  }

  const args = [
    "-hide_banner",
    "-nostdin",
    "-nostats",
    "-loglevel",
    "error",
    "-progress",
    "pipe:1",
    "-y",
    "-ss",
    startSec.toFixed(3),
    "-i",
    input.sourcePath,
    "-t",
    durationSec.toFixed(3),
    "-vf",
    filters.join(","),
    "-map",
    "0:v:0",
    "-map",
    "0:a:0",
    "-sn",
    "-dn",
    "-c:v",
    RENDER_TARGET.videoCodec,
    "-profile:v",
    RENDER_TARGET.profile,
    "-level",
    RENDER_TARGET.level,
    "-pix_fmt",
    RENDER_TARGET.pixelFormat,
    "-preset",
    RENDER_TARGET.preset,
    "-crf",
    String(RENDER_TARGET.crf),
    "-c:a",
    RENDER_TARGET.audioCodec,
    "-b:a",
    RENDER_TARGET.audioBitrate,
    "-ac",
    String(RENDER_TARGET.audioChannels),
    "-ar",
    String(RENDER_TARGET.audioSampleRate),
    "-movflags",
    "+faststart",
    input.outputPath,
  ];

  return { args, durationSec, width, height };
}

/** Convenience: plan straight from an approved render request. */
export function planFromRenderRequest(
  request: RenderRequest,
  paths: { sourcePath: string; outputPath: string; captionsPath?: string; fontsDir?: string },
): RenderPlan {
  return planRender({
    sourcePath: paths.sourcePath,
    outputPath: paths.outputPath,
    startSec: request.startSec,
    endSec: request.endSec,
    width: request.width,
    height: request.height,
    captionsPath: paths.captionsPath,
    fontsDir: paths.fontsDir,
  });
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}
