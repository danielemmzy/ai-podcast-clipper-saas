/**
 * The composition root for source adapters.
 *
 * `defaultSourceRegistry()` in `lib/sources/index.ts` is deliberately
 * dependency-free, so every URL kind in it refuses to probe: nothing has
 * injected a yt-dlp runner or fetcher. That is correct for tests and for a
 * machine with no binary, but it also means URL ingestion can never work —
 * a registered adapter that is never wired is indistinguishable from an
 * unsupported one.
 *
 * This module is the missing link. It resolves the approved O-05 binary and
 * the portable FFmpeg pair, builds the spawn runner/fetcher, and — when a
 * Twitch Client-ID is present — the chat replay fetcher, then hands them to the
 * same adapters the registry already validates. No adapter, contract or
 * capability rule changes; only the injection happens here.
 *
 * Failure is explicit, never silent degradation:
 *
 *  - a missing binary or FFmpeg pair disables URL ingestion with a reason the
 *    caller can show the operator;
 *  - a missing Client-ID leaves chat replay off (`chatReplay: false`) while
 *    media ingestion keeps working, which is T-013's "chat is a signal, never
 *    a dependency" rule;
 *  - `URL_INGESTION_ENABLED=false` is a hard kill switch that ignores a valid
 *    binary.
 *
 * Nothing here performs a network request. Construction is filesystem and
 * environment inspection only, so calling it is free and safe.
 */

import {
  TWITCH_CHAT_UNAVAILABLE_REASON,
  createSourceRegistry,
  createSpawnYtDlpFetcher,
  createSpawnYtDlpRunner,
  createTwitchAdapter,
  createTwitchGqlChatFetcher,
  createUploadAdapter,
  createYouTubeAdapter,
  resolveFfmpegDir,
  resolveYtDlpBinary,
} from "../lib/sources/index.ts";
import type {
  SourceAdapter,
  SourceRegistry,
  TwitchChatFetcher,
} from "../lib/sources/index.ts";

export interface UrlIngestionConfig {
  /** True only when a runner *and* a fetcher were both constructed. */
  enabled: boolean;
  /** Operator-facing explanation. Never contains a credential. */
  reason: string;
  binaryPath: string | null;
  ffmpegDir: string | null;
  /** True only when a Client-ID was supplied and the fetcher was built. */
  chatReplay: boolean;
}

export interface UrlIngestionOptions {
  env?: Record<string, string | undefined>;
  startDir?: string;
  platform?: NodeJS.Platform;
}

export interface ComposedSourceRegistry {
  registry: SourceRegistry;
  config: UrlIngestionConfig;
}

function disabled(reason: string): UrlIngestionConfig {
  return {
    enabled: false,
    reason,
    binaryPath: null,
    ffmpegDir: null,
    chatReplay: false,
  };
}

/**
 * Decide whether URL ingestion can work on this machine, without doing any of
 * it. Callers use the returned reason verbatim when a URL source is refused, so
 * the operator sees "yt-dlp is not installed" rather than "unsupported".
 */
export function resolveUrlIngestionConfig(
  options: UrlIngestionOptions = {},
): UrlIngestionConfig {
  const env = options.env ?? process.env;

  if ((env.URL_INGESTION_ENABLED ?? "").trim() === "false") {
    return disabled(
      "URL ingestion is switched off by URL_INGESTION_ENABLED=false.",
    );
  }

  let binaryPath: string;
  try {
    binaryPath = resolveYtDlpBinary({
      env,
      ...(options.startDir === undefined
        ? {}
        : { startDir: options.startDir }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    });
  } catch (error) {
    return disabled(
      `The approved yt-dlp binary is not installed, so links cannot be read. ` +
        (error instanceof Error ? error.message : "The resolver failed."),
    );
  }

  let ffmpegDir: string;
  try {
    ffmpegDir = resolveFfmpegDir({
      env,
      ...(options.startDir === undefined
        ? {}
        : { startDir: options.startDir }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    });
  } catch (error) {
    return disabled(
      `The portable FFmpeg pair is not installed, so a link cannot be cut into ` +
        `audio. ` +
        (error instanceof Error ? error.message : "The resolver failed."),
    );
  }

  const clientId = (env.TWITCH_CLIENT_ID ?? "").trim();
  const chatReplay = clientId !== "";

  return {
    enabled: true,
    reason: chatReplay
      ? "URL ingestion is wired: yt-dlp, FFmpeg and Twitch chat replay."
      : `URL ingestion is wired: yt-dlp and FFmpeg. ${TWITCH_CHAT_UNAVAILABLE_REASON}.`,
    binaryPath,
    ffmpegDir,
    chatReplay,
  };
}

/**
 * Build the production registry.
 *
 * The upload adapter is always present: an upload needs no binary. The URL
 * adapters are added only when the configuration resolved, so a machine
 * without yt-dlp keeps the current, honest refusal instead of a half-wired
 * adapter that fails mid-fetch.
 */
export function createProductionSourceRegistry(
  options: UrlIngestionOptions = {},
): ComposedSourceRegistry {
  const config = resolveUrlIngestionConfig(options);
  const adapters: SourceAdapter[] = [createUploadAdapter()];

  if (!config.enabled || config.binaryPath === null || config.ffmpegDir === null) {
    // The URL kinds stay *registered* but unwired, so a link is refused as an
    // unsupported capability carrying the resolver's reason — not as an
    // unknown kind, which would read as "this app does not accept links".
    adapters.push(
      createYouTubeAdapter({ unavailableReason: config.reason }),
      createTwitchAdapter({
        unavailableReason: config.reason,
        chatUnavailableReason: config.reason,
      }),
    );
    return { registry: createSourceRegistry(adapters), config };
  }

  const env = options.env ?? process.env;
  const runner = createSpawnYtDlpRunner({
    binaryPath: config.binaryPath,
    env,
  });
  const fetcher = createSpawnYtDlpFetcher({
    binaryPath: config.binaryPath,
    ffmpegDir: config.ffmpegDir,
    env,
  });

  const clientId = (env.TWITCH_CLIENT_ID ?? "").trim();
  let chatFetcher: TwitchChatFetcher | undefined;
  if (clientId !== "") {
    chatFetcher = createTwitchGqlChatFetcher({ clientId });
  }

  adapters.push(
    createYouTubeAdapter({ runner, fetcher }),
    createTwitchAdapter({
      runner,
      fetcher,
      ...(chatFetcher === undefined ? {} : { chatFetcher }),
    }),
  );

  return { registry: createSourceRegistry(adapters), config };
}
