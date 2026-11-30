import test from "node:test";
import assert from "node:assert/strict";

import {
  AdapterContractError,
  InvalidSourceUrlError,
  RangeRequestError,
  SourceRejectedError,
  UnsupportedCapabilityError,
  YtDlpError,
  createSourceRegistry,
  createTwitchAdapter,
  createYouTubeAdapter,
  defaultSourceRegistry,
} from "../../src/lib/sources/index.ts";
import type {
  SourceRangeRequest,
  YtDlpRunner,
} from "../../src/lib/sources/index.ts";

const YOUTUBE_ID = "dQw4w9WgXcQ";
const YOUTUBE_URL = `https://www.youtube.com/watch?v=${YOUTUBE_ID}`;
const TWITCH_URL = "https://www.twitch.tv/videos/123456789";

const YOUTUBE_INFO = {
  id: YOUTUBE_ID,
  title: "A public YouTube VOD",
  duration: 5_400,
  width: 1920,
  height: 1080,
  fps: 30,
  filesize_approx: 1_500_000_000,
  language: "en",
  is_live: false,
  live_status: "was_live",
  availability: "public",
  has_drm: false,
};

const TWITCH_INFO = {
  id: "123456789",
  title: "A public Twitch VOD",
  duration: 10_800,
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

function youtubeRegistry(runner: YtDlpRunner) {
  return createSourceRegistry([createYouTubeAdapter({ runner })]);
}

function twitchRegistry(runner: YtDlpRunner) {
  return createSourceRegistry([createTwitchAdapter({ runner })]);
}

const RANGE: SourceRangeRequest = {
  sourceId: "source-1",
  startSec: 600,
  endSec: 1_200,
  durationSec: 5_400,
  sourceUrl: YOUTUBE_URL,
};

/* ---------------------------------------------------- default stays honest */

test("without a runner the default registry still refuses both URL kinds", async () => {
  const registry = defaultSourceRegistry();

  assert.deepEqual(registry.capabilities("YOUTUBE"), {
    probe: false,
    range: false,
    chatReplay: false,
  });
  assert.deepEqual(registry.capabilities("TWITCH"), {
    probe: false,
    range: false,
    chatReplay: false,
  });

  await assert.rejects(
    () => registry.probe({ kind: "YOUTUBE", url: YOUTUBE_URL }),
    (error: unknown) =>
      error instanceof UnsupportedCapabilityError && /O-05/.test(error.message),
  );
  assert.throws(
    () => registry.planRange("TWITCH", { ...RANGE, sourceUrl: TWITCH_URL }),
    (error: unknown) =>
      error instanceof UnsupportedCapabilityError &&
      /T-013/.test(error.message),
  );
});

/* --------------------------------------------------------------- YouTube */

test("a configured YouTube adapter declares media capabilities, not chat", () => {
  const registry = youtubeRegistry(runnerReturning(YOUTUBE_INFO));
  assert.deepEqual(registry.capabilities("YOUTUBE"), {
    probe: true,
    range: true,
    chatReplay: false,
  });
});

test("a YouTube probe maps yt-dlp metadata through the registry", async () => {
  const registry = youtubeRegistry(runnerReturning(YOUTUBE_INFO));
  const meta = await registry.probe({ kind: "YOUTUBE", url: YOUTUBE_URL });

  assert.equal(meta.kind, "YOUTUBE");
  assert.equal(meta.providerId, YOUTUBE_ID);
  assert.equal(meta.title, "A public YouTube VOD");
  assert.equal(meta.durationSec, 5_400);
  assert.equal(meta.width, 1920);
  assert.equal(meta.height, 1080);
  assert.equal(meta.fps, 30);
  assert.equal(meta.language, "en");
  assert.equal(meta.isLive, false);
  assert.equal(meta.isPrivate, false);
  assert.equal(meta.requiresAuth, false);
  assert.equal(meta.hasDrm, false);
});

test("the URL id is used when yt-dlp omits one", async () => {
  const registry = youtubeRegistry(
    runnerReturning({ ...YOUTUBE_INFO, id: undefined }),
  );
  const meta = await registry.probe({ kind: "YOUTUBE", url: YOUTUBE_URL });
  assert.equal(meta.providerId, YOUTUBE_ID);
});

test("unavailable YouTube sources are refused by the registry, not the adapter", async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ is_live: true }, "LIVE"],
    [{ live_status: "is_upcoming" }, "LIVE"],
    [{ live_status: "post_live" }, "LIVE"],
    [{ availability: "private" }, "PRIVATE"],
    [{ has_drm: true }, "DRM"],
    [{ formats: [{ has_drm: true }] }, "DRM"],
    [{ availability: "subscriber_only" }, "AUTH_REQUIRED"],
    [{ availability: "premium" }, "AUTH_REQUIRED"],
  ];

  for (const [override, code] of cases) {
    const registry = youtubeRegistry(
      runnerReturning({ ...YOUTUBE_INFO, ...override }),
    );
    await assert.rejects(
      () => registry.probe({ kind: "YOUTUBE", url: YOUTUBE_URL }),
      (error: unknown) =>
        error instanceof SourceRejectedError && error.code === code,
      code,
    );
  }
});

test("a YouTube range plan is pure yt-dlp-sections data with a canonical locator", () => {
  const registry = youtubeRegistry(runnerReturning(YOUTUBE_INFO));
  const plan = registry.planRange("YOUTUBE", {
    ...RANGE,
    sourceUrl: `https://youtu.be/${YOUTUBE_ID}`,
  });

  assert.deepEqual(plan, {
    kind: "YOUTUBE",
    method: "yt-dlp-sections",
    startSec: 600,
    endSec: 1_200,
    durationSec: 5_400,
    locator: YOUTUBE_URL,
    singleObject: true,
  });
});

test("a URL range plan needs the canonical URL and the right host", () => {
  const registry = youtubeRegistry(runnerReturning(YOUTUBE_INFO));

  assert.throws(
    () => registry.planRange("YOUTUBE", { ...RANGE, sourceUrl: undefined }),
    RangeRequestError,
  );
  assert.throws(
    () =>
      registry.planRange("YOUTUBE", {
        ...RANGE,
        sourceUrl: "https://www.twitch.tv/videos/123456789",
      }),
    InvalidSourceUrlError,
  );
});

test("the registry still rejects an inverted or past-the-end range first", () => {
  const registry = youtubeRegistry(runnerReturning(YOUTUBE_INFO));

  assert.throws(
    () => registry.planRange("YOUTUBE", { ...RANGE, endSec: 600 }),
    RangeRequestError,
  );
  assert.throws(
    () => registry.planRange("YOUTUBE", { ...RANGE, endSec: 5_400.5 }),
    RangeRequestError,
  );
});

test("a probe without a URL is a contract error", async () => {
  const registry = youtubeRegistry(runnerReturning(YOUTUBE_INFO));
  await assert.rejects(
    () => registry.probe({ kind: "YOUTUBE" }),
    AdapterContractError,
  );
});

test("metadata without a finite duration is refused, never guessed", async () => {
  const registry = youtubeRegistry(
    runnerReturning({ ...YOUTUBE_INFO, duration: undefined }),
  );
  await assert.rejects(
    () => registry.probe({ kind: "YOUTUBE", url: YOUTUBE_URL }),
    (error: unknown) =>
      error instanceof SourceRejectedError && error.code === "UNKNOWN",
  );
});

/* ------------------------------------------------------ runner failures */

test("a yt-dlp private-video failure becomes a typed rejection", async () => {
  const registry = youtubeRegistry(
    runnerThrowing(
      new YtDlpError("yt-dlp exited 1", {
        args: [],
        exitCode: 1,
        stderr: "ERROR: Private video. Sign in if you've been granted access",
      }),
    ),
  );

  await assert.rejects(
    () => registry.probe({ kind: "YOUTUBE", url: YOUTUBE_URL }),
    (error: unknown) =>
      error instanceof SourceRejectedError && error.code === "PRIVATE",
  );
});

test("a failure yt-dlp does not explain is not disguised as unavailable", async () => {
  const failure = new YtDlpError("yt-dlp exited 1", {
    args: [],
    exitCode: 1,
    stderr: "ERROR: network is unreachable",
  });
  const registry = youtubeRegistry(runnerThrowing(failure));

  await assert.rejects(
    () => registry.probe({ kind: "YOUTUBE", url: YOUTUBE_URL }),
    (error: unknown) => error === failure,
  );
});

/* ----------------------------------------------------------------- Twitch */

test("a configured Twitch adapter probes a VOD and plans the media range", async () => {
  const registry = twitchRegistry(runnerReturning(TWITCH_INFO));

  const meta = await registry.probe({ kind: "TWITCH", url: TWITCH_URL });
  assert.equal(meta.kind, "TWITCH");
  assert.equal(meta.providerId, "123456789");
  assert.equal(meta.durationSec, 10_800);
  assert.equal(meta.isLive, false);

  const plan = registry.planRange("TWITCH", {
    ...RANGE,
    sourceUrl: "https://m.twitch.tv/somechannel/videos/123456789",
  });
  assert.equal(plan.method, "yt-dlp-sections");
  assert.equal(plan.locator, TWITCH_URL);
  assert.equal(plan.singleObject, true);
});

test("a live Twitch stream is refused until a VOD exists", async () => {
  const registry = twitchRegistry(
    runnerReturning({ ...TWITCH_INFO, is_live: true }),
  );
  await assert.rejects(
    () => registry.probe({ kind: "TWITCH", url: TWITCH_URL }),
    (error: unknown) =>
      error instanceof SourceRejectedError && error.code === "LIVE",
  );
});

test("chat replay is not claimed without a fetch port", () => {
  const registry = twitchRegistry(runnerReturning(TWITCH_INFO));
  assert.equal(registry.capabilities("TWITCH").chatReplay, false);
});
