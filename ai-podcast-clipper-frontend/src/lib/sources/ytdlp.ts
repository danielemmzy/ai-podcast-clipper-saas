/**
 * The yt-dlp boundary (T-012/T-013 skeleton).
 *
 * yt-dlp is a CLI, not an HTTP API, so the adapter contract is split in two:
 *
 *   1. **Probe** asks yt-dlp for metadata (`-J`) and maps that JSON into
 *      `SourceMeta`. The JSON is untrusted: every field is type-checked before
 *      it can reach the registry.
 *   2. **Plan** is pure data. A range plan names the method
 *      (`yt-dlp-sections`) and the canonical URL; it does not run anything.
 *      `buildYtDlpRangeArgs` is the one place the range argv is defined, so the
 *      future fetch step cannot quietly diverge from the plan.
 *
 * The binary is never downloaded here. `resolveYtDlpBinary` only looks in
 * `YTDLP_PATH`, `tools/yt-dlp/` and `PATH`, and refuses with a typed error that
 * names O-05. That keeps the default registry refusing exactly as it did
 * before this file existed.
 *
 * No env validation, no Prisma, no S3: this module must stay importable by a
 * plain `node --test` process.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import path from "node:path";

import type { SourceKind, SourceMeta } from "../contracts.ts";
import { OPERATING_RESERVE, preflightDisk } from "../pipeline/disk.ts";
import { redactText } from "../pipeline/log.ts";
import { assertFetchedRangeDuration } from "./base.ts";
import { parseSourceUrl } from "./url.ts";
import type { ParsedSourceUrl } from "./url.ts";
import {
  AdapterContractError,
  AudioVerificationError,
  RangeRequestError,
  SourceRejectedError,
  UnsupportedCapabilityError,
} from "./types.ts";
import type {
  FetchedRange,
  RangePlan,
  SourceAdapter,
  SourceChatRequest,
  SourceFetchRequest,
  SourceRangeRequest,
} from "./types.ts";
import { countChatByWindow } from "./twitch-chat.ts";
import type { TwitchChatFetcher } from "./twitch-chat.ts";

export const YTDLP_APPROVAL_NOTE =
  "yt-dlp is installed but URL ingestion is disabled; inject a runner/fetcher and get explicit approval (O-05) before enabling it";

/** The directory and file T-001's sibling installer would populate. */
export const YTDLP_DIR = "tools/yt-dlp";

const HTTP_PROTOCOLS = new Set(["http:", "https:"]);

/* ------------------------------------------------------------------ errors */

export class YtDlpMissingError extends Error {
  readonly searched: string[];
  readonly ticket: string;

  constructor(searched: string[], detail?: string) {
    const shown = searched.slice(0, 6);
    if (searched.length > shown.length) {
      shown.push(`…and ${searched.length - shown.length} more`);
    }
    super(
      `yt-dlp not found. Looked in: ${shown.length > 0 ? shown.join(", ") : "(nothing)"}.` +
        `${detail ? ` ${detail}` : ""} ` +
        `Approve O-05, then set YTDLP_PATH or place the pinned binary in ${YTDLP_DIR}/.`,
    );
    this.name = "YtDlpMissingError";
    this.searched = searched;
    this.ticket = "O-05";
  }
}

/** yt-dlp ran but the caller cannot trust the result. */
export class YtDlpError extends Error {
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
  readonly timedOut: boolean;

  constructor(
    message: string,
    options: {
      args: readonly string[];
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      stderr?: string;
      timedOut?: boolean;
      cause?: unknown;
    },
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "YtDlpError";
    this.args = options.args;
    this.exitCode = options.exitCode ?? null;
    this.signal = options.signal ?? null;
    this.stderr = options.stderr ?? "";
    this.timedOut = options.timedOut ?? false;
  }
}

/** The JSON was not an object at all, so no metadata can be read from it. */
export class YtDlpInfoError extends Error {
  constructor(message: string) {
    super(`yt-dlp returned unusable metadata: ${message}`);
    this.name = "YtDlpInfoError";
  }
}

/* -------------------------------------------------------------------- info */

export interface YtDlpFormatInfo {
  width?: number;
  height?: number;
  fps?: number;
  filesize?: number;
  filesize_approx?: number;
  has_drm?: boolean;
}

/**
 * The subset of yt-dlp's `-J` output this app reads. Everything is optional on
 * purpose: providers omit fields, and a missing field must be handled by the
 * mapper, not assumed into existence.
 */
export interface YtDlpInfo {
  id?: string;
  title?: string;
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  filesize?: number;
  filesize_approx?: number;
  thumbnail?: string;
  language?: string;
  is_live?: boolean;
  live_status?: string;
  availability?: string;
  has_drm?: boolean;
  /** yt-dlp's alternate spelling, present on some extractors. */
  _has_drm?: boolean;
  formats?: YtDlpFormatInfo[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function positive(value: unknown): number | undefined {
  const number = finite(value);
  return number !== undefined && number > 0 ? number : undefined;
}

function positiveInt(value: unknown): number | undefined {
  const number = positive(value);
  return number !== undefined && Number.isInteger(number) ? number : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  const number = finite(value);
  return number !== undefined && number >= 0 && Number.isInteger(number)
    ? number
    : undefined;
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function httpUrl(value: unknown): string | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  try {
    const parsed = new URL(raw);
    return HTTP_PROTOCOLS.has(parsed.protocol) ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Normalise one yt-dlp object into known fields. Unknown keys are dropped, and
 * a value of the wrong type is dropped rather than coerced.
 */
export function parseYtDlpInfo(raw: unknown): YtDlpInfo {
  if (!isRecord(raw)) {
    throw new YtDlpInfoError(
      `expected a JSON object, got ${Array.isArray(raw) ? "an array" : typeof raw}`,
    );
  }

  const info: YtDlpInfo = {};

  const id = text(raw.id);
  if (id !== undefined) info.id = id;
  const title = text(raw.title);
  if (title !== undefined) info.title = title;

  const duration = positive(raw.duration);
  if (duration !== undefined) info.duration = duration;
  const width = positiveInt(raw.width);
  if (width !== undefined) info.width = width;
  const height = positiveInt(raw.height);
  if (height !== undefined) info.height = height;
  const fps = positive(raw.fps);
  if (fps !== undefined) info.fps = fps;
  const filesize = nonNegativeInt(raw.filesize);
  if (filesize !== undefined) info.filesize = filesize;
  const filesizeApprox = nonNegativeInt(raw.filesize_approx);
  if (filesizeApprox !== undefined) info.filesize_approx = filesizeApprox;

  const thumbnail = httpUrl(raw.thumbnail);
  if (thumbnail !== undefined) info.thumbnail = thumbnail;
  const language = text(raw.language);
  if (language !== undefined && language.length >= 2 && language.length <= 16) {
    info.language = language;
  }

  if (typeof raw.is_live === "boolean") info.is_live = raw.is_live;
  const liveStatus = text(raw.live_status);
  if (liveStatus !== undefined) info.live_status = liveStatus;
  const availability = text(raw.availability);
  if (availability !== undefined) info.availability = availability;
  if (typeof raw.has_drm === "boolean") info.has_drm = raw.has_drm;
  if (typeof raw._has_drm === "boolean") info._has_drm = raw._has_drm;

  if (Array.isArray(raw.formats)) {
    const formats: YtDlpFormatInfo[] = [];
    for (const entry of raw.formats) {
      if (!isRecord(entry)) continue;
      const format: YtDlpFormatInfo = {};
      const formatWidth = positiveInt(entry.width);
      if (formatWidth !== undefined) format.width = formatWidth;
      const formatHeight = positiveInt(entry.height);
      if (formatHeight !== undefined) format.height = formatHeight;
      const formatFps = positive(entry.fps);
      if (formatFps !== undefined) format.fps = formatFps;
      const formatSize = nonNegativeInt(entry.filesize);
      if (formatSize !== undefined) format.filesize = formatSize;
      const formatApprox = nonNegativeInt(entry.filesize_approx);
      if (formatApprox !== undefined) format.filesize_approx = formatApprox;
      if (typeof entry.has_drm === "boolean") format.has_drm = entry.has_drm;
      formats.push(format);
    }
    info.formats = formats;
  }

  return info;
}

const LIVE_STATUSES = new Set(["is_live", "is_upcoming", "post_live"]);
const AUTH_AVAILABILITIES = new Set([
  "premium",
  "subscriber_only",
  "needs_auth",
  "members_only",
]);

/**
 * yt-dlp metadata -> the app's `SourceMeta`. Availability flags are reported,
 * not enforced: the registry is the single place that refuses a source, so an
 * adapter cannot silently reinterpret "members-only" as "public".
 */
export function toSourceMeta(
  kind: SourceKind,
  raw: unknown,
  fallbackProviderId?: string,
): SourceMeta {
  let info: YtDlpInfo;
  try {
    info = parseYtDlpInfo(raw);
  } catch (error) {
    if (error instanceof YtDlpInfoError) {
      throw new SourceRejectedError("UNKNOWN", error.message);
    }
    throw error;
  }

  if (info.title === undefined) {
    throw new SourceRejectedError("UNKNOWN", "yt-dlp returned no title");
  }
  if (info.duration === undefined) {
    throw new SourceRejectedError(
      "UNKNOWN",
      "yt-dlp did not report a finite duration, so ranges cannot be planned",
    );
  }

  const providerId = info.id ?? fallbackProviderId;
  const hasDrm =
    info.has_drm === true ||
    info._has_drm === true ||
    (info.formats ?? []).some((format) => format.has_drm === true);

  const meta: SourceMeta = {
    kind,
    title: info.title,
    durationSec: info.duration,
    isLive:
      info.is_live === true ||
      (info.live_status !== undefined && LIVE_STATUSES.has(info.live_status)),
    isPrivate: info.availability === "private",
    requiresAuth:
      info.availability !== undefined &&
      AUTH_AVAILABILITIES.has(info.availability),
    hasDrm,
  };

  if (providerId !== undefined) meta.providerId = providerId;
  if (info.width !== undefined) meta.width = info.width;
  if (info.height !== undefined) meta.height = info.height;
  if (info.fps !== undefined) meta.fps = info.fps;
  const sizeBytes = info.filesize ?? info.filesize_approx;
  if (sizeBytes !== undefined) meta.sizeBytes = sizeBytes;
  if (info.thumbnail !== undefined) meta.thumbnailUrl = info.thumbnail;
  if (info.language !== undefined) meta.language = info.language;

  return meta;
}

/* ---------------------------------------------------------------- rejection */

const DRM_PATTERN = /\bdrm\b|protected by drm|digital rights management/i;
const LIVE_PATTERN =
  /live event will begin|is currently live|is live now|premieres in|live event has ended/i;
const AUTH_PATTERN =
  /members-only|members only|join this channel|subscriber|subscription|sign in to confirm|login required|requires authentication|premium/i;
const PRIVATE_PATTERN = /private video|video is private|\bprivate\b/i;
const FORBIDDEN_PATTERN = /http error 403|403 forbidden|\bforbidden\b/i;
const RATE_LIMIT_PATTERN = /http error 429|too many requests|rate.?limit/i;
const UNAVAILABLE_PATTERN =
  /video unavailable|is unavailable|not available in your country|removed by the uploader/i;

/**
 * Turn a yt-dlp failure message into a typed refusal, or `null` when the text
 * does not identify one. Precedence mirrors `classifySource`: live, then DRM,
 * then private, then auth. A 403 is treated as private/region-locked so the UI
 * can say something useful instead of showing a raw CLI error.
 */
export function classifyYtDlpFailure(
  output: string,
): SourceRejectedError | null {
  const message = redactText(output.trim()).slice(0, 300);

  if (LIVE_PATTERN.test(message)) {
    return new SourceRejectedError(
      "LIVE",
      "this is an active or unfinished livestream; wait until the VOD is ready",
    );
  }
  if (DRM_PATTERN.test(message)) {
    return new SourceRejectedError(
      "DRM",
      "DRM-protected content is never processed",
    );
  }
  if (RATE_LIMIT_PATTERN.test(message)) {
    return new SourceRejectedError(
      "UNKNOWN",
      `the provider is rate limiting requests; try again later: ${message}`,
    );
  }
  if (PRIVATE_PATTERN.test(message) || FORBIDDEN_PATTERN.test(message)) {
    return new SourceRejectedError(
      "PRIVATE",
      `the source is not publicly accessible: ${message}`,
    );
  }
  if (AUTH_PATTERN.test(message)) {
    return new SourceRejectedError(
      "AUTH_REQUIRED",
      "subscriber-only or login-gated content is out of scope",
    );
  }
  if (UNAVAILABLE_PATTERN.test(message)) {
    return new SourceRejectedError(
      "UNKNOWN",
      `yt-dlp could not read this source: ${message}`,
    );
  }
  return null;
}

/* --------------------------------------------------------------------- argv */

function assertHttpUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RangeRequestError(`expected an http(s) URL, got ${url}`);
  }
  if (!HTTP_PROTOCOLS.has(parsed.protocol)) {
    throw new RangeRequestError(`only http(s) URLs are accepted, got ${url}`);
  }
}

/** Seconds with at most three decimals, never exponent notation. */
export function formatSectionSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeRequestError(
      `section time must be finite and >= 0, got ${seconds}`,
    );
  }
  return seconds.toFixed(3).replace(/\.?0+$/, "");
}

export function buildYtDlpProbeArgs(url: string): string[] {
  assertHttpUrl(url);
  // `--ignore-config` keeps a user's yt-dlp config from changing what a probe
  // means. This app never relies on cookies or per-user options.
  return ["-J", "--no-playlist", "--no-warnings", "--ignore-config", url];
}

export interface YtDlpRangeArgsInput {
  url: string;
  startSec: number;
  endSec: number;
  /** Absolute output path. yt-dlp treats `%` as a template character. */
  outputPath: string;
  /**
   * Directory containing the portable `ffmpeg`/`ffprobe` pair. Passed to
   * yt-dlp as `--ffmpeg-location`; the global PATH is never relied on.
   */
  ffmpegDir?: string;
}

/**
 * The one definition of a range fetch. Audio is extracted to mono 16 kHz for
 * ASR, and keyframes are forced at the cut so the segment duration is the
 * duration that was asked for (± the project's 2 s tolerance), not the nearest
 * preceding keyframe.
 */
export function buildYtDlpRangeArgs(input: YtDlpRangeArgsInput): string[] {
  assertHttpUrl(input.url);
  if (!Number.isFinite(input.startSec) || input.startSec < 0) {
    throw new RangeRequestError(
      `startSec must be finite and >= 0, got ${input.startSec}`,
    );
  }
  if (!Number.isFinite(input.endSec) || input.endSec <= input.startSec) {
    throw new RangeRequestError(
      `endSec (${input.endSec}) must be greater than startSec (${input.startSec})`,
    );
  }
  if (input.outputPath.trim() === "") {
    throw new RangeRequestError("outputPath is empty");
  }
  if (input.ffmpegDir !== undefined && input.ffmpegDir.trim() === "") {
    throw new RangeRequestError("ffmpegDir is empty");
  }

  const args = [
    "--ignore-config",
    "--no-playlist",
    "--no-warnings",
    "-f",
    "bestaudio/best",
    "--extract-audio",
    "--audio-format",
    "wav",
    "--postprocessor-args",
    "ExtractAudio:-ac 1 -ar 16000",
    "--force-keyframes-at-cuts",
    "--download-sections",
    `*${formatSectionSeconds(input.startSec)}-${formatSectionSeconds(input.endSec)}`,
  ];

  if (input.ffmpegDir !== undefined) {
    args.push("--ffmpeg-location", input.ffmpegDir);
  }

  args.push("-o", input.outputPath, input.url);
  return args;
}

/* ------------------------------------------------------------------- binary */

export function ytDlpExecutableName(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
}

export interface ResolveYtDlpOptions {
  env?: Record<string, string | undefined>;
  startDir?: string;
  platform?: NodeJS.Platform;
}

export function resolveYtDlpBinary(options: ResolveYtDlpOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const file = ytDlpExecutableName(platform);
  const searched: string[] = [];

  const override = env.YTDLP_PATH?.trim();
  if (override !== undefined && override !== "") {
    searched.push(`YTDLP_PATH=${override}`);
    if (existsSync(override)) return override;
    throw new YtDlpMissingError(
      searched,
      "YTDLP_PATH is set but the file does not exist.",
    );
  }

  let dir = path.resolve(options.startDir ?? process.cwd());
  for (let level = 0; level < 5; level += 1) {
    const candidate = path.join(dir, "tools", "yt-dlp", file);
    searched.push(candidate);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  for (const entry of (env.PATH ?? "").split(path.delimiter)) {
    if (entry === "") continue;
    const candidate = path.join(entry, file);
    searched.push(candidate);
    if (existsSync(candidate)) return candidate;
  }

  throw new YtDlpMissingError(searched);
}

/* ------------------------------------------------------------------- ffmpeg */

export class FfmpegMissingError extends Error {
  readonly directory: string;
  readonly missing: readonly string[];
  readonly searched: readonly string[];
  readonly ticket = "T-001";

  constructor(
    directory: string,
    missing: readonly string[],
    searched: readonly string[] = [],
  ) {
    const where =
      directory === "" ? "the project tools directory" : directory;
    super(
      `FFmpeg is not usable for range extraction at ${where}: ` +
        `missing ${missing.length > 0 ? missing.join(", ") : "ffmpeg/ffprobe"}. ` +
        "Install the portable pair (T-001) or set FFMPEG_PATH.",
    );
    this.name = "FfmpegMissingError";
    this.directory = directory;
    this.missing = missing;
    this.searched = searched;
  }
}

interface FfmpegNames {
  ffmpeg: string;
  ffprobe: string;
}

function ffmpegNames(platform: NodeJS.Platform): FfmpegNames {
  return platform === "win32"
    ? { ffmpeg: "ffmpeg.exe", ffprobe: "ffprobe.exe" }
    : { ffmpeg: "ffmpeg", ffprobe: "ffprobe" };
}

function missingFfmpegTools(
  dir: string,
  platform: NodeJS.Platform,
): string[] {
  const names = ffmpegNames(platform);
  return [names.ffmpeg, names.ffprobe].filter(
    (name) => !existsSync(path.join(dir, name)),
  );
}

export interface ResolveFfmpegDirOptions {
  env?: Record<string, string | undefined>;
  startDir?: string;
  platform?: NodeJS.Platform;
}

/**
 * Resolve the *directory* passed to `--ffmpeg-location`. Unlike `resolveTool`,
 * this deliberately has no PATH fallback: a range fetch must use the portable
 * pair so a machine-wide FFmpeg cannot change what a fetch means.
 */
export function resolveFfmpegDir(
  options: ResolveFfmpegDirOptions = {},
): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const searched: string[] = [];

  const override = env.FFMPEG_PATH?.trim();
  if (override !== undefined && override !== "") {
    const dir = path.dirname(override);
    searched.push(dir);
    const missing = missingFfmpegTools(dir, platform);
    if (missing.length === 0) return dir;
    throw new FfmpegMissingError(dir, missing, searched);
  }

  let dir = path.resolve(options.startDir ?? process.cwd());
  for (let level = 0; level < 5; level += 1) {
    const candidate = path.join(dir, "tools", "ffmpeg");
    searched.push(candidate);
    if (existsSync(candidate)) {
      const missing = missingFfmpegTools(candidate, platform);
      if (missing.length === 0) return candidate;
      throw new FfmpegMissingError(candidate, missing, searched);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  throw new FfmpegMissingError("", ["ffmpeg", "ffprobe"], searched);
}

/* --------------------------------------------------------------- audio probe */

export interface AudioProbeResult {
  durationSec: number;
  channels: number;
  sampleRateHz: number;
}

/** The seam tests replace so no real ffprobe is needed for mocked fetches. */
export type AudioProbe = (audioPath: string) => Promise<AudioProbeResult>;

export class AudioProbeError extends Error {
  readonly stderr: string;

  constructor(message: string, stderr = "") {
    super(message);
    this.name = "AudioProbeError";
    this.stderr = stderr;
  }
}

function numeric(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Parse the small `-of json` subset the fetcher asks ffprobe for. */
export function parseFfprobeJson(raw: unknown): AudioProbeResult {
  if (!isRecord(raw)) {
    throw new AudioProbeError("ffprobe returned a non-object");
  }

  const streams: unknown[] = Array.isArray(raw.streams) ? raw.streams : [];
  const audio = streams.find(
    (stream) =>
      isRecord(stream) &&
      (stream.codec_type === undefined || stream.codec_type === "audio"),
  );
  if (!isRecord(audio)) {
    throw new AudioProbeError("ffprobe reported no audio stream");
  }

  const channels = numeric(audio.channels);
  const sampleRateHz = numeric(audio.sample_rate);
  const format = isRecord(raw.format) ? raw.format : undefined;
  const durationSec = format === undefined ? undefined : numeric(format.duration);

  if (
    channels === undefined ||
    sampleRateHz === undefined ||
    durationSec === undefined
  ) {
    throw new AudioProbeError(
      "ffprobe did not report duration, channels and sample rate",
    );
  }

  return { durationSec, channels, sampleRateHz };
}

export interface FfprobeAudioProbeOptions {
  ffprobePath: string;
  prefixArgs?: readonly string[];
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
const MAX_PROBE_STDOUT = 1024 * 1024;
const MAX_PROBE_STDERR = 16 * 1024;

export function createFfprobeAudioProbe(
  options: FfprobeAudioProbeOptions,
): AudioProbe {
  if (options.ffprobePath.trim() === "") {
    throw new Error("ffprobe path is empty");
  }
  const ffprobePath = options.ffprobePath;
  const prefixArgs = options.prefixArgs ?? [];
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const env =
    options.env === undefined
      ? process.env
      : { ...process.env, ...options.env };

  return (audioPath: string): Promise<AudioProbeResult> => {
    const args = [
      ...prefixArgs,
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=channels,sample_rate",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      audioPath,
    ];

    return new Promise<AudioProbeResult>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      let overflow = false;

      let child: ChildProcess;
      try {
        child = spawn(ffprobePath, args, {
          env,
          shell: false,
          windowsHide: true,
        });
      } catch (error) {
        reject(new AudioProbeError("ffprobe could not start", String(error)));
        return;
      }

      const finish = (error?: Error, value?: AudioProbeResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error !== undefined) {
          reject(error);
          return;
        }
        if (value === undefined) {
          reject(new AudioProbeError("ffprobe returned no result"));
          return;
        }
        resolve(value);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (settled) return;
        stdout += chunk;
        if (Buffer.byteLength(stdout, "utf8") > MAX_PROBE_STDOUT) {
          overflow = true;
          child.kill();
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        if (settled) return;
        stderr = (stderr + chunk).slice(-MAX_PROBE_STDERR);
      });

      child.on("error", (error: NodeJS.ErrnoException) => {
        finish(
          new AudioProbeError(
            `ffprobe could not start: ${error.message}`,
            stderr,
          ),
        );
      });

      child.on("close", (code) => {
        if (timedOut) {
          finish(
            new AudioProbeError(
              `ffprobe timed out after ${timeoutMs} ms`,
              stderr,
            ),
          );
          return;
        }
        if (overflow) {
          finish(new AudioProbeError("ffprobe printed too much JSON", stderr));
          return;
        }
        if (code !== 0) {
          finish(
            new AudioProbeError(
              `ffprobe exited ${code ?? "by signal"}: ${stderr.trim().slice(0, 300)}`,
              stderr,
            ),
          );
          return;
        }

        try {
          finish(undefined, parseFfprobeJson(JSON.parse(stdout) as unknown));
        } catch (error) {
          finish(
            error instanceof AudioProbeError
              ? error
              : new AudioProbeError("ffprobe printed invalid JSON", stderr),
          );
        }
      });
    });
  };
}

/* ------------------------------------------------------------------ fetcher */

export class InsufficientDiskError extends Error {
  readonly freeBytes: number;
  readonly requiredBytes: number;

  constructor(freeBytes: number, requiredBytes: number) {
    super(
      `Only ${freeBytes} bytes free; a range fetch needs ${requiredBytes} ` +
        "including the 1 GiB operating reserve.",
    );
    this.name = "InsufficientDiskError";
    this.freeBytes = freeBytes;
    this.requiredBytes = requiredBytes;
  }
}

export class FetchedOutputTooLargeError extends Error {
  readonly bytes: number;
  readonly maxBytes: number;

  constructor(bytes: number, maxBytes: number) {
    super(
      `Fetched audio is ${bytes} bytes, above the ${maxBytes}-byte output cap`,
    );
    this.name = "FetchedOutputTooLargeError";
    this.bytes = bytes;
    this.maxBytes = maxBytes;
  }
}

export interface YtDlpFetcher {
  fetch(request: SourceFetchRequest): Promise<FetchedRange>;
}

export interface SpawnYtDlpFetcherOptions {
  binaryPath: string;
  /**
   * Prepended to the yt-dlp invocation. Needed when the "binary" is an
   * interpreter (`python -m yt_dlp`) and when a test drives a fake script.
   */
  prefixArgs?: readonly string[];
  /** Directory containing the portable ffmpeg/ffprobe pair. */
  ffmpegDir: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: Record<string, string | undefined>;
  /** Replaced in tests so no real ffprobe process is needed. */
  probeAudio?: AudioProbe;
  /** Replaced in tests so no real disk measurement is needed. */
  freeBytes?: () => Promise<number>;
  platform?: NodeJS.Platform;
}

const DEFAULT_FETCH_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024 * 1024;
const MAX_FETCH_STDERR = 64 * 1024;

async function measureFreeBytes(dir: string): Promise<number> {
  const stats = await statfs(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

function assertFetchDisk(freeBytes: number): void {
  if (!Number.isFinite(freeBytes) || freeBytes < 0) {
    throw new RangeError(`freeBytes must be >= 0, got ${freeBytes}`);
  }
  if (freeBytes < OPERATING_RESERVE) {
    throw new InsufficientDiskError(freeBytes, OPERATING_RESERVE);
  }
  const verdict = preflightDisk({
    stage: "render",
    freeBytes,
    scope: "local",
  });
  if (!verdict.ok) {
    throw new InsufficientDiskError(freeBytes, verdict.requiredBytes);
  }
}

/**
 * Remove the requested output and yt-dlp's own partial siblings. The basename
 * is unique per chunk, so this cannot delete an unrelated file. Best effort:
 * cleanup failure must not mask the original error.
 */
export function cleanupPartialOutput(outputPath: string): string[] {
  const dir = path.dirname(outputPath);
  const base = path.basename(outputPath);
  const candidates = new Set<string>([outputPath]);

  try {
    for (const name of readdirSync(dir)) {
      if (name === base) continue;
      if (
        name.startsWith(`${base}.part`) ||
        name.startsWith(`${base}.temp`) ||
        name.startsWith(`${base}.ytdl`)
      ) {
        candidates.add(path.join(dir, name));
      }
    }
  } catch {
    // The directory may already be gone; the exact path is still attempted.
  }

  const removed: string[] = [];
  for (const candidate of candidates) {
    try {
      rmSync(candidate, { force: true });
      removed.push(candidate);
    } catch {
      // Best effort only.
    }
  }
  return removed;
}

export function createSpawnYtDlpFetcher(
  options: SpawnYtDlpFetcherOptions,
): YtDlpFetcher {
  if (options.binaryPath.trim() === "") {
    throw new Error("yt-dlp binary path is empty");
  }
  const platform = options.platform ?? process.platform;
  const names = ffmpegNames(platform);
  const missing = missingFfmpegTools(options.ffmpegDir, platform);
  if (missing.length > 0) {
    throw new FfmpegMissingError(options.ffmpegDir, missing, [
      options.ffmpegDir,
    ]);
  }

  const binaryPath = options.binaryPath;
  const prefixArgs = options.prefixArgs ?? [];
  const ffmpegDir = options.ffmpegDir;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const env =
    options.env === undefined
      ? process.env
      : { ...process.env, ...options.env };
  const probeAudio =
    options.probeAudio ??
    createFfprobeAudioProbe({
      ffprobePath: path.join(ffmpegDir, names.ffprobe),
      timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
      env: options.env,
    });
  const freeBytes = options.freeBytes;

  return {
    async fetch(request: SourceFetchRequest): Promise<FetchedRange> {
      if (request.sourceUrl === undefined || request.sourceUrl.trim() === "") {
        throw new RangeRequestError("a URL fetch needs sourceUrl");
      }
      if (request.outputPath.trim() === "") {
        throw new RangeRequestError("outputPath is empty");
      }
      if (!path.isAbsolute(request.outputPath)) {
        throw new RangeRequestError(
          `outputPath must be absolute, got ${request.outputPath}`,
        );
      }
      if (!Number.isFinite(request.durationSec) || request.durationSec <= 0) {
        throw new RangeRequestError(
          `durationSec must be finite and > 0, got ${request.durationSec}`,
        );
      }
      if (request.endSec > request.durationSec + 1e-6) {
        throw new RangeRequestError(
          `range ${request.startSec}-${request.endSec} ends past the source duration (${request.durationSec})`,
        );
      }

      const args = [
        ...prefixArgs,
        ...buildYtDlpRangeArgs({
          url: request.sourceUrl,
          startSec: request.startSec,
          endSec: request.endSec,
          outputPath: request.outputPath,
          ffmpegDir,
        }),
      ];

      const outputDir = path.dirname(request.outputPath);
      const measured =
        freeBytes === undefined
          ? await measureFreeBytes(outputDir)
          : await freeBytes();
      assertFetchDisk(measured);

      const run = new Promise<void>((resolve, reject) => {
        let stderr = "";
        let settled = false;
        let timedOut = false;
        let overflow = false;

        let child: ChildProcess;
        try {
          child = spawn(binaryPath, args, {
            env,
            shell: false,
            windowsHide: true,
          });
        } catch (error) {
          cleanupPartialOutput(request.outputPath);
          reject(
            new YtDlpError("yt-dlp could not start", {
              args,
              cause: error,
            }),
          );
          return;
        }

        const finish = (error?: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error !== undefined) reject(error);
          else resolve();
        };

        const timer = setTimeout(() => {
          timedOut = true;
          child.kill();
        }, timeoutMs);

        // yt-dlp writes progress to stderr; cap it so a noisy provider cannot
        // grow the parent's memory during a long range.
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          if (settled) return;
          stderr = (stderr + chunk).slice(-MAX_FETCH_STDERR);
          if (Buffer.byteLength(stderr, "utf8") > MAX_FETCH_STDERR) {
            overflow = true;
            child.kill();
          }
        });

        // stdout is unused for a download; drain it so the pipe cannot fill.
        child.stdout?.resume();

        child.on("error", (error: NodeJS.ErrnoException) => {
          cleanupPartialOutput(request.outputPath);
          finish(
            new YtDlpError(`yt-dlp could not start: ${error.message}`, {
              args,
              stderr,
              cause: error,
            }),
          );
        });

        child.on("close", (code, signal) => {
          if (timedOut) {
            cleanupPartialOutput(request.outputPath);
            finish(
              new YtDlpError(`yt-dlp timed out after ${timeoutMs} ms`, {
                args,
                exitCode: code,
                signal,
                stderr,
                timedOut: true,
              }),
            );
            return;
          }
          if (overflow) {
            cleanupPartialOutput(request.outputPath);
            finish(
              new YtDlpError("yt-dlp produced too much diagnostic output", {
                args,
                exitCode: code,
                signal,
                stderr,
              }),
            );
            return;
          }
          if (code !== 0) {
            cleanupPartialOutput(request.outputPath);
            finish(
              new YtDlpError(
                `yt-dlp exited ${code ?? "by signal"}: ${stderr.trim().slice(0, 500)}`,
                { args, exitCode: code, signal, stderr },
              ),
            );
            return;
          }
          finish();
        });
      });

      await run;

      let size: number;
      try {
        const stats = statSync(request.outputPath);
        size = stats.size;
      } catch {
        cleanupPartialOutput(request.outputPath);
        throw new YtDlpError(
          "yt-dlp exited 0 but wrote no audio file",
          { args },
        );
      }

      if (size <= 0) {
        cleanupPartialOutput(request.outputPath);
        throw new YtDlpError("yt-dlp wrote an empty audio file", { args });
      }
      if (size > maxOutputBytes) {
        cleanupPartialOutput(request.outputPath);
        throw new FetchedOutputTooLargeError(size, maxOutputBytes);
      }

      let probed: AudioProbeResult;
      try {
        probed = await probeAudio(request.outputPath);
      } catch (error) {
        cleanupPartialOutput(request.outputPath);
        throw error;
      }

      const expectedSec = request.endSec - request.startSec;
      try {
        assertFetchedRangeDuration(expectedSec, probed.durationSec);
        if (probed.channels !== 1 || probed.sampleRateHz !== 16_000) {
          throw new AudioVerificationError(
            probed.channels,
            probed.sampleRateHz,
          );
        }
      } catch (error) {
        cleanupPartialOutput(request.outputPath);
        throw error;
      }

      return {
        audioPath: request.outputPath,
        startSec: request.startSec,
        endSec: request.endSec,
        durationSec: probed.durationSec,
        channels: probed.channels,
        sampleRateHz: probed.sampleRateHz,
      };
    },
  };
}

/* ------------------------------------------------------------------- runner */

/** The seam tests replace, and a future fetch step will use. */
export interface YtDlpRunner {
  probe(url: string): Promise<unknown>;
}

export interface SpawnYtDlpRunnerOptions {
  binaryPath: string;
  /**
   * Prepended to every invocation. Needed when the "binary" is an interpreter
   * (`python -m yt_dlp`) and when a test drives a fake yt-dlp script. The
   * production default is an empty list.
   */
  prefixArgs?: readonly string[];
  timeoutMs?: number;
  maxStdoutBytes?: number;
  /** Extra environment variables for the child. Tests use this; production
   * inherits the process environment. */
  env?: Record<string, string | undefined>;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_STDOUT = 32 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;

/**
 * Run `yt-dlp -J` and return the parsed JSON. Nothing is retried here: a probe
 * is a single read, and an unavailable source must fail fast instead of
 * hammering the provider. The caller (registry/action) decides what a failure
 * means.
 */
export function createSpawnYtDlpRunner(
  options: SpawnYtDlpRunnerOptions,
): YtDlpRunner {
  if (options.binaryPath.trim() === "") {
    throw new Error("yt-dlp binary path is empty");
  }
  const binaryPath = options.binaryPath;
  const prefixArgs = options.prefixArgs ?? [];
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT;
  const env =
    options.env === undefined
      ? process.env
      : { ...process.env, ...options.env };

  return {
    probe(url: string): Promise<unknown> {
      const args = [...prefixArgs, ...buildYtDlpProbeArgs(url)];

      return new Promise<unknown>((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        let timedOut = false;
        let overflow = false;

        let child: ChildProcess;
        try {
          child = spawn(binaryPath, args, {
            env,
            shell: false,
            windowsHide: true,
          });
        } catch (error) {
          reject(
            new YtDlpError("yt-dlp could not start", {
              args,
              cause: error,
            }),
          );
          return;
        }

        const finish = (error?: Error, value?: unknown): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error !== undefined) reject(error);
          else resolve(value);
        };

        const timer = setTimeout(() => {
          timedOut = true;
          child.kill();
        }, timeoutMs);

        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          if (settled) return;
          stdout += chunk;
          if (Buffer.byteLength(stdout, "utf8") > maxStdoutBytes) {
            overflow = true;
            child.kill();
          }
        });

        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          if (settled) return;
          stderr = (stderr + chunk).slice(-MAX_STDERR);
        });

        child.on("error", (error: NodeJS.ErrnoException) => {
          finish(
            new YtDlpError(`yt-dlp could not start: ${error.message}`, {
              args,
              stderr,
              cause: error,
            }),
          );
        });

        child.on("close", (code, signal) => {
          if (timedOut) {
            finish(
              new YtDlpError(`yt-dlp timed out after ${timeoutMs} ms`, {
                args,
                exitCode: code,
                signal,
                stderr,
                timedOut: true,
              }),
            );
            return;
          }
          if (overflow) {
            finish(
              new YtDlpError(
                `yt-dlp produced more than ${maxStdoutBytes} bytes of JSON`,
                { args, exitCode: code, signal, stderr },
              ),
            );
            return;
          }
          if (code !== 0) {
            finish(
              new YtDlpError(
                `yt-dlp exited ${code ?? "by signal"}: ${stderr.trim().slice(0, 500)}`,
                { args, exitCode: code, signal, stderr },
              ),
            );
            return;
          }

          try {
            finish(undefined, JSON.parse(stdout) as unknown);
          } catch (error) {
            finish(
              new YtDlpError("yt-dlp printed invalid JSON", {
                args,
                exitCode: code,
                signal,
                stderr,
                cause: error,
              }),
            );
          }
        });
      });
    },
  };
}

/* ------------------------------------------------------------------ adapter */

export type UrlSourceKind = Extract<SourceKind, "YOUTUBE" | "TWITCH">;

export interface YtDlpAdapterOptions {
  /** Injected by the composition root once O-05 makes a real binary usable. */
  runner?: YtDlpRunner;
  /** The real range fetcher. Without it, `fetchRange` is refused. */
  fetcher?: YtDlpFetcher;
  /** The Twitch chat replay port. Without it, `chatReplay` stays false. */
  chatFetcher?: TwitchChatFetcher;
  /** Why probe/range are unavailable when nothing is configured. */
  unavailableReason?: string;
  /** Why chat replay is unavailable even when media probing works. */
  chatUnavailableReason?: string;
}

function canonicalProbeUrl(
  kind: UrlSourceKind,
  raw: string | undefined,
): ParsedSourceUrl {
  if (raw === undefined || raw.trim() === "") {
    throw new AdapterContractError(kind, "probe requires the source URL");
  }
  return parseSourceUrl(kind, raw);
}

function canonicalRangeUrl(
  kind: UrlSourceKind,
  request: SourceRangeRequest,
): ParsedSourceUrl {
  if (request.sourceUrl === undefined || request.sourceUrl.trim() === "") {
    throw new RangeRequestError(
      "a URL source needs sourceUrl in the range request",
    );
  }
  return parseSourceUrl(kind, request.sourceUrl);
}

function canonicalChatUrl(
  kind: UrlSourceKind,
  request: SourceChatRequest,
): ParsedSourceUrl {
  if (request.sourceUrl === undefined || request.sourceUrl.trim() === "") {
    throw new RangeRequestError("a chat request needs sourceUrl");
  }
  return parseSourceUrl(kind, request.sourceUrl);
}

/**
 * One implementation for YouTube and Twitch. When nothing is supplied the
 * adapter is deliberately the same refusing adapter T-011 shipped, so the
 * default registry's behaviour does not change until the composition root
 * injects a runner/fetcher.
 */
export function createYtDlpAdapter(
  kind: UrlSourceKind,
  options: YtDlpAdapterOptions = {},
): SourceAdapter {
  const runner = options.runner;
  const fetcher = options.fetcher;
  const chatFetcher = options.chatFetcher;
  const configured = runner !== undefined || fetcher !== undefined;
  const reason = options.unavailableReason ?? YTDLP_APPROVAL_NOTE;
  const chatReason =
    options.chatUnavailableReason ??
    "chat replay is not wired into this adapter yet";

  return {
    kind,
    capabilities: {
      probe: runner !== undefined,
      range: configured,
      chatReplay: chatFetcher !== undefined,
    },
    unavailableReason: configured ? chatReason : reason,

    async probe(request) {
      if (runner === undefined) {
        throw new UnsupportedCapabilityError(kind, "probe", reason);
      }

      const parsed = canonicalProbeUrl(kind, request.url);

      let raw: unknown;
      try {
        raw = await runner.probe(parsed.url);
      } catch (error) {
        if (error instanceof YtDlpError) {
          const rejected = classifyYtDlpFailure(
            error.stderr === "" ? error.message : error.stderr,
          );
          if (rejected !== null) throw rejected;
        }
        throw error;
      }

      return toSourceMeta(kind, raw, parsed.providerId);
    },

    planRange(request: SourceRangeRequest): RangePlan {
      if (!configured) {
        throw new UnsupportedCapabilityError(kind, "range", reason);
      }

      const parsed = canonicalRangeUrl(kind, request);
      return {
        kind,
        method: "yt-dlp-sections",
        startSec: request.startSec,
        endSec: request.endSec,
        durationSec: request.durationSec,
        locator: parsed.url,
        singleObject: true,
      };
    },

    async fetchRange(request: SourceFetchRequest): Promise<FetchedRange> {
      if (fetcher === undefined) {
        throw new UnsupportedCapabilityError(kind, "range", reason);
      }

      const parsed = canonicalRangeUrl(kind, request);
      const canonical: SourceFetchRequest = {
        ...request,
        sourceUrl: parsed.url,
      };

      try {
        return await fetcher.fetch(canonical);
      } catch (error) {
        if (error instanceof YtDlpError) {
          const rejected = classifyYtDlpFailure(
            error.stderr === "" ? error.message : error.stderr,
          );
          if (rejected !== null) throw rejected;
        }
        throw error;
      }
    },

    async fetchChat(
      request: SourceChatRequest,
    ): Promise<number[] | null> {
      if (chatFetcher === undefined) {
        throw new UnsupportedCapabilityError(
          kind,
          "chatReplay",
          chatReason,
        );
      }

      const parsed = canonicalChatUrl(kind, request);

      let raw: unknown;
      try {
        raw = await chatFetcher.fetchReplay(parsed.providerId);
      } catch {
        // Chat is a signal, never a dependency.
        return null;
      }
      if (raw === null) return null;

      return countChatByWindow(raw, request.windows);
    },
  };
}
