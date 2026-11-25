/**
 * `ffprobe` as a gate, not a log line.
 *
 * A render is only allowed to become `DONE` when the file on disk actually is
 * what the plan asked for: MP4, 1080x1920, both streams, duration within 0.2 s.
 * A mismatch carries the probe output so the failure explains itself.
 *
 * The parsing and the verdict are pure; only `probeFile` starts a process.
 */

import { assertSegmentProof, SegmentVerificationError } from "../lib/contracts.ts";
import type { SegmentProof } from "../lib/contracts.ts";
import { resolveTool } from "../lib/pipeline/tools.ts";
import type { ResolvedTool } from "../lib/pipeline/tools.ts";
import { runCapture } from "./ffmpeg-run.ts";
import type { SpawnFn } from "./ffmpeg-run.ts";

export const RENDER_DURATION_TOLERANCE_SEC = 0.2;
export const SEGMENT_DURATION_TOLERANCE_SEC = 2;

export interface MediaProbe {
  formatName: string | null;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  hasVideo: boolean;
  hasAudio: boolean;
}

export class ProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProbeError";
  }
}

export class RenderVerificationError extends Error {
  readonly reasons: string[];
  readonly probe: MediaProbe;

  constructor(reasons: string[], probe: MediaProbe) {
    super(
      `Rendered clip failed verification: ${reasons.join("; ")} ` +
        `(probe: ${JSON.stringify({
          format: probe.formatName,
          duration: probe.durationSec,
          size: `${probe.width ?? "?"}x${probe.height ?? "?"}`,
          video: probe.videoCodec,
          audio: probe.audioCodec,
        })})`,
    );
    this.name = "RenderVerificationError";
    this.reasons = reasons;
    this.probe = probe;
  }
}

interface RawStream {
  codec_type?: unknown;
  codec_name?: unknown;
  width?: unknown;
  height?: unknown;
}

interface RawProbe {
  streams?: unknown;
  format?: {
    format_name?: unknown;
    duration?: unknown;
  };
}

function finiteNumber(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Tolerates the variants FFmpeg emits: duration as a string, missing streams,
 * an audio-only file, and a truncated file with no duration at all.
 */
export function parseProbeJson(raw: string): MediaProbe {
  let parsed: RawProbe;
  try {
    parsed = JSON.parse(raw) as RawProbe;
  } catch {
    throw new ProbeError("ffprobe did not return JSON");
  }

  const streams = Array.isArray(parsed.streams)
    ? (parsed.streams as RawStream[])
    : [];

  const video = streams.find((stream) => stream.codec_type === "video");
  const audio = streams.find((stream) => stream.codec_type === "audio");

  return {
    formatName:
      typeof parsed.format?.format_name === "string"
        ? parsed.format.format_name
        : null,
    durationSec: finiteNumber(parsed.format?.duration),
    width: finiteNumber(video?.width),
    height: finiteNumber(video?.height),
    videoCodec: typeof video?.codec_name === "string" ? video.codec_name : null,
    audioCodec: typeof audio?.codec_name === "string" ? audio.codec_name : null,
    hasVideo: video !== undefined,
    hasAudio: audio !== undefined,
  };
}

export interface VerifyRenderExpectation {
  width: number;
  height: number;
  durationSec: number;
  /** Default true: the deliverable is an MP4 with a faststart moov. */
  requireMp4?: boolean;
}

export interface Verification {
  ok: boolean;
  reasons: string[];
}

export function verifyRenderOutput(
  probe: MediaProbe,
  expected: VerifyRenderExpectation,
): Verification {
  const reasons: string[] = [];

  if (!probe.hasVideo) reasons.push("no video stream");
  if (!probe.hasAudio) reasons.push("no audio stream");

  if (probe.hasVideo) {
    if (probe.width !== expected.width || probe.height !== expected.height) {
      reasons.push(
        `expected ${expected.width}x${expected.height}, got ${probe.width ?? "?"}x${probe.height ?? "?"}`,
      );
    }
  }

  if (expected.requireMp4 !== false) {
    const format = probe.formatName ?? "";
    if (!format.split(",").includes("mp4")) {
      reasons.push(`expected an mp4 container, got "${format || "unknown"}"`);
    }
  }

  if (probe.durationSec === null) {
    reasons.push("duration is unknown");
  } else if (
    Math.abs(probe.durationSec - expected.durationSec) >
    RENDER_DURATION_TOLERANCE_SEC + 1e-9
  ) {
    reasons.push(
      `duration ${probe.durationSec.toFixed(3)} s is off by more than ${RENDER_DURATION_TOLERANCE_SEC} s ` +
        `from the planned ${expected.durationSec.toFixed(3)} s`,
    );
  }

  return { ok: reasons.length === 0, reasons };
}

export function assertVerifiedRender(
  probe: MediaProbe,
  expected: VerifyRenderExpectation,
): void {
  const verdict = verifyRenderOutput(probe, expected);
  if (!verdict.ok) throw new RenderVerificationError(verdict.reasons, probe);
}

/**
 * The same trust rule applied to a downloaded source segment: a range request
 * that quietly returns a two-second fragment must not become a transcript.
 */
export function verifyDownloadedSegment(
  probe: MediaProbe,
  requested: { startSec: number; endSec: number },
  toleranceSec = SEGMENT_DURATION_TOLERANCE_SEC,
): Verification {
  if (probe.durationSec === null) {
    return { ok: false, reasons: ["segment duration is unknown"] };
  }
  if (!probe.hasAudio) {
    return { ok: false, reasons: ["segment has no audio stream"] };
  }

  const proof: SegmentProof = {
    requestedStartSec: requested.startSec,
    requestedEndSec: requested.endSec,
    actualStartSec: 0,
    actualEndSec: probe.durationSec,
    durationSec: probe.durationSec,
    vcodec: probe.videoCodec ?? "none",
    acodec: probe.audioCodec ?? "none",
  };

  try {
    assertSegmentProof(proof, toleranceSec);
  } catch (error) {
    if (error instanceof SegmentVerificationError) {
      return { ok: false, reasons: [error.detail] };
    }
    throw error;
  }

  return { ok: true, reasons: [] };
}

export interface ProbeFileOptions {
  ffprobe?: ResolvedTool;
  timeoutMs?: number;
  spawnFn?: SpawnFn;
  killTree?: (pid: number | undefined) => void;
}

export const PROBE_ARGS = [
  "-v",
  "error",
  "-print_format",
  "json",
  "-show_format",
  "-show_streams",
] as const;

export async function probeFile(
  filePath: string,
  options: ProbeFileOptions = {},
): Promise<MediaProbe> {
  const tool = options.ffprobe ?? resolveTool("ffprobe");
  const result = await runCapture({
    command: tool.path,
    args: [...PROBE_ARGS, filePath],
    timeoutMs: options.timeoutMs ?? 30_000,
    spawnFn: options.spawnFn,
    killTree: options.killTree,
  });
  return parseProbeJson(result.stdout);
}
