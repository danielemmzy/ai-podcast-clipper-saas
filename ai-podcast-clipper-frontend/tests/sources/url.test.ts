import test from "node:test";
import assert from "node:assert/strict";

import {
  InvalidSourceUrlError,
  parseSourceUrl,
} from "../../src/lib/sources/index.ts";

function rejects(
  kind: "YOUTUBE" | "TWITCH" | "UPLOAD",
  url: string,
  code: string,
): void {
  assert.throws(
    () => parseSourceUrl(kind, url),
    (error: unknown) =>
      error instanceof InvalidSourceUrlError && error.code === code,
    `${kind} ${url} should be ${code}`,
  );
}

/* ------------------------------------------------------------------ YouTube */

test("YouTube watch, shorts, live and short links canonicalise to one video", () => {
  const id = "dQw4w9WgXcQ";
  const expected = {
    kind: "YOUTUBE" as const,
    url: `https://www.youtube.com/watch?v=${id}`,
    providerId: id,
  };

  assert.deepEqual(
    parseSourceUrl("YOUTUBE", `https://www.youtube.com/watch?v=${id}`),
    expected,
  );
  assert.deepEqual(
    parseSourceUrl("YOUTUBE", `https://m.youtube.com/watch?v=${id}&t=42s`),
    expected,
  );
  assert.deepEqual(
    parseSourceUrl("YOUTUBE", `https://youtu.be/${id}`),
    expected,
  );
  assert.deepEqual(
    parseSourceUrl("YOUTUBE", `https://www.youtube.com/shorts/${id}`),
    expected,
  );
  assert.deepEqual(
    parseSourceUrl("YOUTUBE", `https://www.youtube.com/live/${id}`),
    expected,
  );
});

test("a YouTube playlist is refused rather than silently treated as its first video", () => {
  rejects(
    "YOUTUBE",
    "https://www.youtube.com/playlist?list=PL1234567890",
    "PLAYLIST",
  );
});

test("YouTube links without a single video id are not VODs", () => {
  rejects("YOUTUBE", "https://www.youtube.com/watch", "NOT_A_VOD");
  rejects("YOUTUBE", "https://www.youtube.com/@somechannel", "NOT_A_VOD");
  rejects("YOUTUBE", "https://www.youtube.com/watch?v=short", "NOT_A_VOD");
});

/* ------------------------------------------------------------------- Twitch */

test("Twitch VOD links canonicalise, including a channel-scoped form", () => {
  assert.deepEqual(
    parseSourceUrl("TWITCH", "https://www.twitch.tv/videos/123456789"),
    {
      kind: "TWITCH",
      url: "https://www.twitch.tv/videos/123456789",
      providerId: "123456789",
    },
  );
  assert.deepEqual(
    parseSourceUrl(
      "TWITCH",
      "https://m.twitch.tv/somechannel/videos/987654321",
    ),
    {
      kind: "TWITCH",
      url: "https://www.twitch.tv/videos/987654321",
      providerId: "987654321",
    },
  );
});

test("a live channel or a clip is not a source", () => {
  rejects("TWITCH", "https://www.twitch.tv/somechannel", "NOT_A_VOD");
  rejects("TWITCH", "https://clips.twitch.tv/SomeClipSlug", "NOT_A_VOD");
  rejects(
    "TWITCH",
    "https://www.twitch.tv/somechannel/clip/SomeClipSlug",
    "NOT_A_VOD",
  );
  rejects("TWITCH", "https://www.twitch.tv/videos/abc", "NOT_A_VOD");
});

/* ------------------------------------------------------------------ general */

test("the wrong provider and non-http schemes are refused", () => {
  rejects("YOUTUBE", "https://vimeo.com/12345", "UNSUPPORTED_HOST");
  rejects(
    "TWITCH",
    "https://youtube.com/watch?v=dQw4w9WgXcQ",
    "UNSUPPORTED_HOST",
  );
  rejects("YOUTUBE", "ftp://youtube.com/watch?v=dQw4w9WgXcQ", "INVALID_URL");
  rejects("YOUTUBE", "not a url", "INVALID_URL");
});

test("an upload cannot be submitted as a URL", () => {
  rejects("UPLOAD", "https://example.com/video.mp4", "INVALID_URL");
});
