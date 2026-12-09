/**
 * URL normalisation for remote sources (T-011's intake edge).
 *
 * Parsing is not probing: this module only decides whether a pasted link is the
 * *shape* the provider uses for a single VOD. Whether that VOD is public, live,
 * private or DRM-protected is the adapter probe's job — and the registry refuses
 * a source the probe marks unavailable. Keeping the two apart is what stops a
 * private link from being accepted just because it parsed.
 */

import type { SourceKind } from "../contracts.ts";

export type UrlSourceKind = Extract<SourceKind, "YOUTUBE" | "TWITCH">;

export type UrlRejectionCode =
  | "INVALID_URL"
  | "UNSUPPORTED_HOST"
  | "NOT_A_VOD"
  | "PLAYLIST";

export class InvalidSourceUrlError extends Error {
  readonly code: UrlRejectionCode;
  readonly url: string;

  constructor(code: UrlRejectionCode, url: string, detail: string) {
    super(`Cannot use this ${code.toLowerCase()} URL: ${detail} (${url})`);
    this.name = "InvalidSourceUrlError";
    this.code = code;
    this.url = url;
  }
}

export interface ParsedSourceUrl {
  kind: UrlSourceKind;
  /** Canonical form, safe to store and show. */
  url: string;
  providerId: string;
}

const YOUTUBE_ID = /^[A-Za-z0-9_-]{6,20}$/;
const TWITCH_VOD_ID = /^\d{3,20}$/;

function parseUrl(raw: string): URL {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidSourceUrlError(
      "INVALID_URL",
      trimmed,
      "expected a full http(s) URL",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new InvalidSourceUrlError(
      "INVALID_URL",
      trimmed,
      "only http(s) links are accepted",
    );
  }
  return parsed;
}

function normaliseHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/^m\./, "");
}

function parseYouTube(url: URL, raw: string): ParsedSourceUrl {
  const host = normaliseHost(url.hostname);
  const segments = url.pathname.split("/").filter((part) => part !== "");

  let id: string | undefined;

  if (host === "youtu.be") {
    id = segments.length === 1 ? segments[0] : undefined;
  } else if (host === "youtube.com" || host.endsWith(".youtube.com")) {
    if (segments[0] === "playlist") {
      throw new InvalidSourceUrlError(
        "PLAYLIST",
        raw,
        "a playlist is not a single source; submit one video at a time",
      );
    }
    if (segments[0] === "watch") {
      id = url.searchParams.get("v") ?? undefined;
    } else if (
      (segments[0] === "shorts" || segments[0] === "live") &&
      segments.length === 2
    ) {
      id = segments[1];
    }
  } else {
    throw new InvalidSourceUrlError(
      "UNSUPPORTED_HOST",
      raw,
      "expected a youtube.com, youtu.be or twitch.tv link",
    );
  }

  if (id === undefined || !YOUTUBE_ID.test(id)) {
    throw new InvalidSourceUrlError(
      "NOT_A_VOD",
      raw,
      "expected a single YouTube video (watch, shorts or youtu.be link)",
    );
  }

  return {
    kind: "YOUTUBE",
    url: `https://www.youtube.com/watch?v=${id}`,
    providerId: id,
  };
}

function parseTwitch(url: URL, raw: string): ParsedSourceUrl {
  const host = normaliseHost(url.hostname);
  if (host === "clips.twitch.tv") {
    throw new InvalidSourceUrlError(
      "NOT_A_VOD",
      raw,
      "a clip is not a source; submit the parent VOD",
    );
  }
  if (host !== "twitch.tv") {
    throw new InvalidSourceUrlError(
      "UNSUPPORTED_HOST",
      raw,
      "expected a twitch.tv link",
    );
  }

  const segments = url.pathname.split("/").filter((part) => part !== "");
  const videosIndex = segments.indexOf("videos");
  const candidate =
    videosIndex >= 0 && videosIndex === segments.length - 2
      ? segments[videosIndex + 1]
      : undefined;

  if (segments.includes("clip")) {
    throw new InvalidSourceUrlError(
      "NOT_A_VOD",
      raw,
      "a clip is not a source; submit the parent VOD",
    );
  }
  if (candidate === undefined || !TWITCH_VOD_ID.test(candidate)) {
    throw new InvalidSourceUrlError(
      "NOT_A_VOD",
      raw,
      "expected a Twitch VOD link (twitch.tv/videos/<id>); live channels and clips are not sources",
    );
  }

  return {
    kind: "TWITCH",
    url: `https://www.twitch.tv/videos/${candidate}`,
    providerId: candidate,
  };
}

/**
 * Infer the provider from the link alone, so a caller that has only the pasted
 * string (the intake form) does not have to ask the operator to pick a kind
 * first. Shape only: a null here means "not a supported host", never "private"
 * or "unavailable" — that is the probe's job.
 */
export function detectSourceKind(raw: string): UrlSourceKind | null {
  let url: URL;
  try {
    url = parseUrl(raw);
  } catch {
    return null;
  }
  const host = normaliseHost(url.hostname);
  if (
    host === "youtu.be" ||
    host === "youtube.com" ||
    host.endsWith(".youtube.com")
  ) {
    return "YOUTUBE";
  }
  if (host === "twitch.tv" || host === "clips.twitch.tv") return "TWITCH";
  return null;
}

export function parseSourceUrl(kind: SourceKind, raw: string): ParsedSourceUrl {
  if (kind === "UPLOAD") {
    throw new InvalidSourceUrlError(
      "INVALID_URL",
      raw,
      "an upload has no URL; use the upload path",
    );
  }
  const url = parseUrl(raw);
  return kind === "YOUTUBE" ? parseYouTube(url, raw) : parseTwitch(url, raw);
}
