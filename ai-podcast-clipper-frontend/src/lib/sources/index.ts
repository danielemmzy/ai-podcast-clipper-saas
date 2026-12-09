/**
 * Source adapters: the public entry point.
 *
 * The default registry is the production wiring. It is deliberately explicit:
 * every kind the schema knows about is present, and the two URL kinds cannot
 * work until O-05 approves yt-dlp. A caller that wants the fixture builds its
 * own registry with `createSourceRegistry([createFixtureAdapter(...)])`.
 *
 * A caller that has a yt-dlp runner can build a working URL adapter with
 * `createYouTubeAdapter({ runner })` / `createTwitchAdapter({ runner })`. The
 * default registry never invents one.
 */

import { createSourceRegistry } from "./registry.ts";
import { twitchAdapter } from "./twitch.ts";
import { createUploadAdapter } from "./upload.ts";
import { youtubeAdapter } from "./youtube.ts";
import type { SourceRegistry } from "./types.ts";

export function defaultSourceRegistry(): SourceRegistry {
  return createSourceRegistry([
    createUploadAdapter(),
    youtubeAdapter,
    twitchAdapter,
  ]);
}

export { createSourceRegistry } from "./registry.ts";
export {
  createUploadAdapter,
  sourceOriginalKey,
  SOURCE_ORIGINAL_PREFIX,
} from "./upload.ts";
export { createFixtureAdapter, FIXTURE_META } from "./fixture.ts";
export {
  createYouTubeAdapter,
  youtubeAdapter,
  YTDLP_APPROVAL_NOTE,
} from "./youtube.ts";
export {
  createTwitchAdapter,
  twitchAdapter,
  TWITCH_CHAT_UNAVAILABLE_REASON,
  TWITCH_UNAVAILABLE_REASON,
} from "./twitch.ts";
export { parseSourceUrl, detectSourceKind, InvalidSourceUrlError } from "./url.ts";
export * from "./types.ts";
export {
  RANGE_TOLERANCE_SEC,
  assertChatRequest,
  assertFetchedRange,
  assertFetchedRangeDuration,
  assertMetaKind,
  assertRangePlanMatches,
  assertRangeRequest,
  assertSourceAvailable,
  classifySource,
} from "./base.ts";
export {
  YTDLP_DIR,
  AudioProbeError,
  FetchedOutputTooLargeError,
  FfmpegMissingError,
  InsufficientDiskError,
  YtDlpError,
  YtDlpInfoError,
  YtDlpMissingError,
  buildYtDlpProbeArgs,
  buildYtDlpRangeArgs,
  classifyYtDlpFailure,
  cleanupPartialOutput,
  createFfprobeAudioProbe,
  createSpawnYtDlpFetcher,
  createSpawnYtDlpRunner,
  createYtDlpAdapter,
  formatSectionSeconds,
  parseFfprobeJson,
  parseYtDlpInfo,
  resolveFfmpegDir,
  resolveYtDlpBinary,
  toSourceMeta,
  ytDlpExecutableName,
} from "./ytdlp.ts";
export type {
  AudioProbe,
  AudioProbeResult,
  FfprobeAudioProbeOptions,
  ResolveFfmpegDirOptions,
  SpawnYtDlpFetcherOptions,
  SpawnYtDlpRunnerOptions,
  YtDlpAdapterOptions,
  YtDlpFetcher,
  YtDlpFormatInfo,
  YtDlpInfo,
  YtDlpRangeArgsInput,
  YtDlpRunner,
} from "./ytdlp.ts";
export {
  countChatByWindow,
  createTwitchGqlChatFetcher,
  parseTwitchChatReplay,
} from "./twitch-chat.ts";
export type {
  ChatReplayWindow,
  FetchLike,
  TwitchChatFetcher,
  TwitchGqlChatFetcherOptions,
} from "./twitch-chat.ts";
