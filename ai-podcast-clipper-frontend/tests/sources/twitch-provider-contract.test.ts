import test from "node:test";
import assert from "node:assert/strict";

import {
  InvalidSourceUrlError,
  SourceRejectedError,
  YtDlpError,
  createSourceRegistry,
  createTwitchAdapter,
  createTwitchGqlChatFetcher,
  parseSourceUrl,
} from "../../src/lib/sources/index.ts";
import type {
  FetchLike,
  TwitchChatFetcher,
  YtDlpRunner,
} from "../../src/lib/sources/index.ts";

/**
 * Deterministic Twitch provider contract tests.
 * No live request is made: the runner and fetch are local fakes.
 */

const VOD_URL = "https://www.twitch.tv/videos/123456789";
const PUBLIC_INFO = {
  id: "123456789",
  title: "Public Twitch VOD",
  duration: 7_200,
  is_live: false,
  live_status: "was_live",
  availability: "public",
  has_drm: false,
};

function runnerReturning(info: unknown): YtDlpRunner {
  return {
    async probe() {
      return info;
    },
  };
}

function runnerThrowing(error: unknown): YtDlpRunner {
  return {
    async probe() {
      throw error;
    },
  };
}

function registry(runner: YtDlpRunner, chatFetcher?: TwitchChatFetcher) {
  return createSourceRegistry([
    createTwitchAdapter({
      runner,
      ...(chatFetcher === undefined ? {} : { chatFetcher }),
    }),
  ]);
}

function ytDlpFailure(stderr: string, timedOut = false): YtDlpError {
  return new YtDlpError(timedOut ? "yt-dlp timed out" : "yt-dlp exited 1", {
    args: [],
    exitCode: timedOut ? null : 1,
    stderr,
    timedOut,
  });
}

/* --------------------------------------------------------------- URL shape */

test("valid public Twitch VOD URLs canonicalise to one provider id", () => {
  for (const raw of [
    VOD_URL,
    "https://m.twitch.tv/videos/123456789",
    "https://www.twitch.tv/somechannel/videos/123456789?t=1h",
  ]) {
    const parsed = parseSourceUrl("TWITCH", raw);
    assert.equal(parsed.kind, "TWITCH");
    assert.equal(parsed.providerId, "123456789");
    assert.equal(parsed.url, VOD_URL);
  }
});

test("invalid Twitch URLs are refused before any provider call", () => {
  for (const raw of [
    "not a url",
    "ftp://twitch.tv/videos/123456789",
    "https://www.twitch.tv/somechannel",
    "https://clips.twitch.tv/AwkwardHelplessSalamanderSwiftRage",
    "https://www.twitch.tv/videos/abc",
    "https://example.com/videos/123456789",
  ]) {
    assert.throws(() => parseSourceUrl("TWITCH", raw), InvalidSourceUrlError);
  }
});

/* ------------------------------------------------------- media probe shape */

test("a valid public VOD maps metadata without downloading media", async () => {
  let probes = 0;
  const meta = await registry({
    async probe() {
      probes += 1;
      return PUBLIC_INFO;
    },
  }).probe({ kind: "TWITCH", url: VOD_URL });

  assert.equal(probes, 1);
  assert.equal(meta.kind, "TWITCH");
  assert.equal(meta.providerId, "123456789");
  assert.equal(meta.title, "Public Twitch VOD");
  assert.equal(meta.durationSec, 7_200);
  assert.equal(meta.isLive, false);
  assert.equal(meta.isPrivate, false);
  assert.equal(meta.requiresAuth, false);
  assert.equal(meta.hasDrm, false);
});

test("a missing VOD is a typed UNKNOWN refusal", async () => {
  const source = registry(
    runnerThrowing(ytDlpFailure("ERROR: Video unavailable. This video has been removed")),
  );
  await assert.rejects(
    () => source.probe({ kind: "TWITCH", url: VOD_URL }),
    (error: unknown) =>
      error instanceof SourceRejectedError && error.code === "UNKNOWN",
  );
});

test("a private or forbidden VOD is refused as PRIVATE", async () => {
  for (const stderr of [
    "ERROR: This video is private",
    "ERROR: HTTP Error 403: Forbidden",
  ]) {
    const source = registry(runnerThrowing(ytDlpFailure(stderr)));
    await assert.rejects(
      () => source.probe({ kind: "TWITCH", url: VOD_URL }),
      (error: unknown) =>
        error instanceof SourceRejectedError && error.code === "PRIVATE",
    );
  }
});

test("subscriber-only or login-gated VODs are refused as AUTH_REQUIRED", async () => {
  for (const availability of ["subscriber_only", "needs_auth", "premium"]) {
    const source = registry(
      runnerReturning({ ...PUBLIC_INFO, availability }),
    );
    await assert.rejects(
      () => source.probe({ kind: "TWITCH", url: VOD_URL }),
      (error: unknown) =>
        error instanceof SourceRejectedError && error.code === "AUTH_REQUIRED",
    );
  }
});

test("DRM-protected VODs are refused as DRM", async () => {
  const flagged = registry(runnerReturning({ ...PUBLIC_INFO, has_drm: true }));
  await assert.rejects(
    () => flagged.probe({ kind: "TWITCH", url: VOD_URL }),
    (error: unknown) =>
      error instanceof SourceRejectedError && error.code === "DRM",
  );

  const byError = registry(
    runnerThrowing(ytDlpFailure("ERROR: This video is protected by DRM")),
  );
  await assert.rejects(
    () => byError.probe({ kind: "TWITCH", url: VOD_URL }),
    (error: unknown) =>
      error instanceof SourceRejectedError && error.code === "DRM",
  );
});

test("a rate-limited provider is a deterministic refusal, never a retry loop", async () => {
  const source = registry(
    runnerThrowing(ytDlpFailure("ERROR: HTTP Error 429: Too Many Requests")),
  );
  await assert.rejects(
    () => source.probe({ kind: "TWITCH", url: VOD_URL }),
    (error: unknown) =>
      error instanceof SourceRejectedError &&
      error.code === "UNKNOWN" &&
      /rate limiting/i.test(error.message),
  );
});

test("a rate-limit refusal redacts credentials or signed query strings from provider output", async () => {
  const source = registry(
    runnerThrowing(
      ytDlpFailure(
        "ERROR: HTTP Error 429: Too Many Requests for https://cdn.example/vod?token=secret123 Authorization: Bearer supersecret",
      ),
    ),
  );
  await assert.rejects(
    () => source.probe({ kind: "TWITCH", url: VOD_URL }),
    (error: unknown) => {
      if (!(error instanceof SourceRejectedError)) return false;
      assert.doesNotMatch(error.message, /secret123|supersecret/);
      assert.match(error.message, /\[redacted\]/);
      return true;
    },
  );
});

test("a provider outage and a timeout stay retryable YtDlpErrors", async () => {
  const outage = ytDlpFailure("ERROR: HTTP Error 503: Service Unavailable");
  await assert.rejects(
    () => registry(runnerThrowing(outage)).probe({ kind: "TWITCH", url: VOD_URL }),
    (error: unknown) => error === outage,
  );

  const timeout = ytDlpFailure("", true);
  await assert.rejects(
    () => registry(runnerThrowing(timeout)).probe({ kind: "TWITCH", url: VOD_URL }),
    (error: unknown) =>
      error === timeout && (error as YtDlpError).timedOut === true,
  );
});

test("malformed provider metadata is refused, not treated as a valid VOD", async () => {
  for (const malformed of [
    "not an object",
    [],
    { id: "123", duration: 7_200 },
    { id: "123", title: "No duration" },
    { id: "123", title: "Bad duration", duration: -5 },
  ]) {
    const source = registry(runnerReturning(malformed));
    await assert.rejects(
      () => source.probe({ kind: "TWITCH", url: VOD_URL }),
      SourceRejectedError,
    );
  }
});

/* ------------------------------------------------------------- chat replay */

test("missing chat replay is unavailable, never a media failure", async () => {
  const noChat: TwitchChatFetcher = {
    async fetchReplay() {
      return null;
    },
  };
  const source = registry(runnerReturning(PUBLIC_INFO), noChat);
  const counts = await source.fetchChat("TWITCH", {
    sourceId: "source-1",
    sourceUrl: VOD_URL,
    windows: [{ startSec: 0, endSec: 60 }],
  });
  assert.equal(counts, null);
});

test("Twitch chat replay fetcher sends the Client-ID and returns unavailable on rate limit, timeout, outage and malformed JSON", async () => {
  const scenarios: Array<{
    name: string;
    fetchImpl: FetchLike;
    timeoutMs?: number;
  }> = [
    {
      name: "rate limit",
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        json: async () => ({}),
      }),
    },
    {
      name: "provider outage",
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        json: async () => ({}),
      }),
    },
    {
      name: "malformed JSON",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("not json");
        },
      }),
    },
    {
      name: "timeout",
      timeoutMs: 15,
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    },
  ];

  for (const scenario of scenarios) {
    const fetcher = createTwitchGqlChatFetcher({
      clientId: "abcdefghijklmnopqrstuvwxyz0123",
      ...(scenario.timeoutMs === undefined
        ? {}
        : { timeoutMs: scenario.timeoutMs }),
      fetchImpl: scenario.fetchImpl,
    });
    const raw = await fetcher.fetchReplay("123456789");
    assert.equal(raw, null, `${scenario.name} must be unavailable chat`);
  }

  const seenHeaders: Record<string, string>[] = [];
  const fetching = createTwitchGqlChatFetcher({
    clientId: "abcdefghijklmnopqrstuvwxyz0123",
    fetchImpl: async (_input, init) => {
      seenHeaders.push(init?.headers ?? {});
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            video: {
              comments: {
                edges: [{ node: { contentOffsetSeconds: 12 } }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        }),
      };
    },
  });
  const replay = await fetching.fetchReplay("123456789");
  assert.equal(seenHeaders[0]?.["Client-ID"], "abcdefghijklmnopqrstuvwxyz0123");
  assert.deepEqual(replay, { comments: [{ content_offset_seconds: 12 }] });
});
