import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  AudioProbeError,
  AudioVerificationError,
  FetchedOutputTooLargeError,
  FfmpegMissingError,
  InsufficientDiskError,
  RangeRequestError,
  RangeVerificationError,
  SourceRejectedError,
  UnsupportedCapabilityError,
  YtDlpError,
  buildYtDlpRangeArgs,
  cleanupPartialOutput,
  createFfprobeAudioProbe,
  createSpawnYtDlpFetcher,
  createSourceRegistry,
  createTwitchAdapter,
  createYouTubeAdapter,
  parseFfprobeJson,
  resolveFfmpegDir,
} from "../../src/lib/sources/index.ts";
import type {
  SourceFetchRequest,
  YtDlpFetcher,
  YtDlpRunner,
} from "../../src/lib/sources/index.ts";

const VIDEO_URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";

/* --------------------------------------------------------------- fixtures */

const FETCH_SCRIPT = `const fs = require("node:fs");
const args = process.argv.slice(2);
const outIndex = args.indexOf("-o");
const outputPath = outIndex >= 0 ? args[outIndex + 1] : null;
const mode = process.env.FAKE_YTDLP_MODE ?? "ok";
const bytes = Number(process.env.FAKE_BYTES ?? "4096");
if (outputPath === null) {
  process.stderr.write("ERROR: no -o argument");
  process.exit(2);
}
if (mode === "private") {
  process.stderr.write("ERROR: Private video. Sign in if you've been granted access");
  process.exit(1);
}
if (mode === "no-file") {
  process.exit(0);
}
if (mode === "hang") {
  fs.writeFileSync(outputPath, Buffer.alloc(64, 1));
  setTimeout(() => {}, 60000);
} else if (mode === "fail") {
  fs.writeFileSync(outputPath, Buffer.alloc(64, 1));
  process.exit(1);
} else {
  fs.writeFileSync(outputPath, Buffer.alloc(bytes, 1));
}
`;

const FFPROBE_SCRIPT = `const mode = process.env.FAKE_FFPROBE_MODE ?? "ok";
if (mode === "garbage") {
  process.stdout.write("not json");
  process.exit(0);
}
if (mode === "fail") {
  process.stderr.write("ffprobe exploded");
  process.exit(1);
}
process.stdout.write(JSON.stringify({
  streams: [{ codec_type: "audio", channels: 1, sample_rate: "16000" }],
  format: { duration: "10.000000" },
}));
`;

function fakeScript(t: TestContext, name: string, source: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ytdlp-fetch-script-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, name);
  writeFileSync(script, source, "utf8");
  return script;
}

function fakeFfmpegDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ytdlp-ffmpeg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const win = process.platform === "win32";
  writeFileSync(path.join(dir, win ? "ffmpeg.exe" : "ffmpeg"), "fake");
  writeFileSync(path.join(dir, win ? "ffprobe.exe" : "ffprobe"), "fake");
  return dir;
}

function outputDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ytdlp-fetch-out-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function request(
  dir: string,
  overrides: Partial<SourceFetchRequest> = {},
): SourceFetchRequest {
  return {
    sourceId: "source-1",
    sourceUrl: VIDEO_URL,
    startSec: 10,
    endSec: 20,
    durationSec: 90,
    outputPath: path.join(dir, "chunk.wav"),
    ...overrides,
  };
}

interface FetcherHarness {
  fetcher: YtDlpFetcher;
  dir: string;
  ffmpegDir: string;
  script: string;
}

function makeFetcher(
  t: TestContext,
  overrides: Record<string, unknown> = {},
): FetcherHarness {
  const script = fakeScript(t, "fake-ytdlp.cjs", FETCH_SCRIPT);
  const ffmpegDir = fakeFfmpegDir(t);
  const dir = outputDir(t);
  const fetcher = createSpawnYtDlpFetcher({
    binaryPath: process.execPath,
    prefixArgs: [script],
    ffmpegDir,
    timeoutMs: 5_000,
    env: { FAKE_YTDLP_MODE: "ok" },
    probeAudio: async () => ({
      durationSec: 10,
      channels: 1,
      sampleRateHz: 16_000,
    }),
    freeBytes: async () => 10 * 1024 * 1024 * 1024,
    ...overrides,
  });
  return { fetcher, dir, ffmpegDir, script };
}

/* -------------------------------------------------------------------- argv */

test("the range argv adds the exact portable FFmpeg directory", () => {
  const args = buildYtDlpRangeArgs({
    url: VIDEO_URL,
    startSec: 10,
    endSec: 20,
    outputPath: "C:\\media\\chunk.wav",
    ffmpegDir: "C:\\project\\tools\\ffmpeg",
  });

  const location = args.indexOf("--ffmpeg-location");
  assert.notEqual(location, -1);
  assert.equal(args[location + 1], "C:\\project\\tools\\ffmpeg");
  assert.equal(args[args.length - 1], VIDEO_URL);
  assert.equal(args[args.length - 2], "C:\\media\\chunk.wav");
  assert.equal(args[args.length - 3], "-o");
  assert.throws(
    () =>
      buildYtDlpRangeArgs({
        url: VIDEO_URL,
        startSec: 10,
        endSec: 20,
        outputPath: "out.wav",
        ffmpegDir: "  ",
      }),
    RangeRequestError,
  );
});

/* ------------------------------------------------------------ ffmpeg dir */

test("resolveFfmpegDir finds the project pair and honours FFMPEG_PATH", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ffmpeg-resolve-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const project = path.join(root, "tools", "ffmpeg");
  mkdirSync(project, { recursive: true });
  const win = process.platform === "win32";
  writeFileSync(path.join(project, win ? "ffmpeg.exe" : "ffmpeg"), "fake");
  writeFileSync(path.join(project, win ? "ffprobe.exe" : "ffprobe"), "fake");

  const nested = path.join(root, "app", "src");
  mkdirSync(nested, { recursive: true });
  assert.equal(resolveFfmpegDir({ env: {}, startDir: nested }), project);

  const override = path.join(project, win ? "ffmpeg.exe" : "ffmpeg");
  assert.equal(
    resolveFfmpegDir({ env: { FFMPEG_PATH: override }, startDir: root }),
    project,
  );
});

test("resolveFfmpegDir never falls back to a PATH install", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ffmpeg-none-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const win = process.platform === "win32";
  writeFileSync(path.join(bin, win ? "ffmpeg.exe" : "ffmpeg"), "fake");
  writeFileSync(path.join(bin, win ? "ffprobe.exe" : "ffprobe"), "fake");

  assert.throws(
    () =>
      resolveFfmpegDir({
        env: { PATH: bin },
        startDir: path.join(root, "app"),
      }),
    (error: unknown) =>
      error instanceof FfmpegMissingError && error.ticket === "T-001",
  );
});

test("a fetcher refuses to be built without the portable pair", (t) => {
  const empty = mkdtempSync(path.join(tmpdir(), "ffmpeg-empty-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const script = fakeScript(t, "fake-ytdlp.cjs", FETCH_SCRIPT);

  assert.throws(
    () =>
      createSpawnYtDlpFetcher({
        binaryPath: process.execPath,
        prefixArgs: [script],
        ffmpegDir: empty,
        probeAudio: async () => ({
          durationSec: 10,
          channels: 1,
          sampleRateHz: 16_000,
        }),
      }),
    (error: unknown) =>
      error instanceof FfmpegMissingError && error.missing.length === 2,
  );
});

/* ----------------------------------------------------------- ffprobe probe */

test("ffprobe JSON is parsed into duration, channels and sample rate", () => {
  assert.deepEqual(
    parseFfprobeJson({
      streams: [{ codec_type: "audio", channels: 1, sample_rate: "16000" }],
      format: { duration: "12.5" },
    }),
    { durationSec: 12.5, channels: 1, sampleRateHz: 16_000 },
  );

  assert.throws(
    () => parseFfprobeJson({ streams: [], format: {} }),
    AudioProbeError,
  );
  assert.throws(() => parseFfprobeJson("nope"), AudioProbeError);
});

test("the ffprobe port runs the binary and rejects unusable output", async (t) => {
  const script = fakeScript(t, "fake-ffprobe.cjs", FFPROBE_SCRIPT);
  const probe = createFfprobeAudioProbe({
    ffprobePath: process.execPath,
    prefixArgs: [script],
    timeoutMs: 5_000,
    env: { FAKE_FFPROBE_MODE: "ok" },
  });
  assert.deepEqual(await probe("unused.wav"), {
    durationSec: 10,
    channels: 1,
    sampleRateHz: 16_000,
  });

  const garbage = createFfprobeAudioProbe({
    ffprobePath: process.execPath,
    prefixArgs: [script],
    timeoutMs: 5_000,
    env: { FAKE_FFPROBE_MODE: "garbage" },
  });
  await assert.rejects(() => garbage("unused.wav"), AudioProbeError);
});

/* --------------------------------------------------------------- fetch path */

test("a successful fetch returns the measured mono 16 kHz range", async (t) => {
  const { fetcher, dir } = makeFetcher(t);
  const result = await fetcher.fetch(request(dir));

  assert.equal(result.audioPath, path.join(dir, "chunk.wav"));
  assert.equal(result.startSec, 10);
  assert.equal(result.endSec, 20);
  assert.equal(result.durationSec, 10);
  assert.equal(result.channels, 1);
  assert.equal(result.sampleRateHz, 16_000);
  assert.equal(existsSync(result.audioPath), true);
});

test("a private video is a typed yt-dlp failure and leaves no file", async (t) => {
  const { fetcher, dir } = makeFetcher(t, {
    env: { FAKE_YTDLP_MODE: "private" },
  });
  const target = request(dir);

  await assert.rejects(
    () => fetcher.fetch(target),
    (error: unknown) =>
      error instanceof YtDlpError && /Private video/.test(error.stderr),
  );
  assert.equal(existsSync(target.outputPath), false);
});

test("a non-zero exit removes the partial output", async (t) => {
  const { fetcher, dir } = makeFetcher(t, {
    env: { FAKE_YTDLP_MODE: "fail" },
  });
  const target = request(dir);

  await assert.rejects(() => fetcher.fetch(target), YtDlpError);
  assert.equal(existsSync(target.outputPath), false);
});

test("a timeout kills the process and removes the partial output", async (t) => {
  const { fetcher, dir } = makeFetcher(t, {
    env: { FAKE_YTDLP_MODE: "hang" },
    timeoutMs: 400,
  });
  const target = request(dir);

  await assert.rejects(
    () => fetcher.fetch(target),
    (error: unknown) => error instanceof YtDlpError && error.timedOut === true,
  );
  assert.equal(existsSync(target.outputPath), false);
});

test("a clean exit with no file is a failure, not a silent empty range", async (t) => {
  const { fetcher, dir } = makeFetcher(t, {
    env: { FAKE_YTDLP_MODE: "no-file" },
  });
  await assert.rejects(
    () => fetcher.fetch(request(dir)),
    (error: unknown) =>
      error instanceof YtDlpError && /wrote no audio/.test(error.message),
  );
});

test("the output cap is enforced and the oversized file is removed", async (t) => {
  const { fetcher, dir } = makeFetcher(t, {
    maxOutputBytes: 128,
    env: { FAKE_YTDLP_MODE: "ok", FAKE_BYTES: "4096" },
  });
  const target = request(dir);

  await assert.rejects(
    () => fetcher.fetch(target),
    (error: unknown) =>
      error instanceof FetchedOutputTooLargeError &&
      error.bytes === 4096 &&
      error.maxBytes === 128,
  );
  assert.equal(existsSync(target.outputPath), false);
});

test("the 1 GiB operating reserve is checked before a process starts", async (t) => {
  const { fetcher, dir } = makeFetcher(t, {
    freeBytes: async () => 100 * 1024 * 1024,
  });
  const target = request(dir);

  await assert.rejects(
    () => fetcher.fetch(target),
    (error: unknown) =>
      error instanceof InsufficientDiskError && error.freeBytes > 0,
  );
  assert.equal(existsSync(target.outputPath), false);
});

test("a wrong duration is rejected and the bytes are removed", async (t) => {
  const { fetcher, dir } = makeFetcher(t, {
    probeAudio: async () => ({
      durationSec: 3,
      channels: 1,
      sampleRateHz: 16_000,
    }),
  });
  const target = request(dir);

  await assert.rejects(
    () => fetcher.fetch(target),
    (error: unknown) =>
      error instanceof RangeVerificationError &&
      error.expectedSec === 10 &&
      error.actualSec === 3,
  );
  assert.equal(existsSync(target.outputPath), false);
});

test("stereo or a wrong sample rate is rejected and the bytes are removed", async (t) => {
  for (const probeAudio of [
    async () => ({ durationSec: 10, channels: 2, sampleRateHz: 16_000 }),
    async () => ({ durationSec: 10, channels: 1, sampleRateHz: 48_000 }),
  ]) {
    const { fetcher, dir } = makeFetcher(t, { probeAudio });
    const target = request(dir);

    await assert.rejects(
      () => fetcher.fetch(target),
      AudioVerificationError,
    );
    assert.equal(existsSync(target.outputPath), false);
  }
});

test("an invalid URL or relative output path is refused before spawning", async (t) => {
  const { fetcher, dir } = makeFetcher(t);

  await assert.rejects(
    () => fetcher.fetch(request(dir, { sourceUrl: "ftp://example.com/v" })),
    RangeRequestError,
  );
  await assert.rejects(
    () => fetcher.fetch(request(dir, { outputPath: "relative.wav" })),
    RangeRequestError,
  );
  await assert.rejects(
    () => fetcher.fetch(request(dir, { endSec: 10 })),
    RangeRequestError,
  );
  await assert.rejects(
    () => fetcher.fetch(request(dir, { endSec: 95 })),
    RangeRequestError,
  );
  await assert.rejects(
    () => fetcher.fetch(request(dir, { durationSec: 0 })),
    RangeRequestError,
  );
});

test("cleanupPartialOutput removes the output and its yt-dlp siblings", (t) => {
  const dir = outputDir(t);
  const outputPath = path.join(dir, "chunk.wav");
  writeFileSync(outputPath, "x");
  writeFileSync(`${outputPath}.part`, "x");
  writeFileSync(`${outputPath}.temp.wav`, "x");
  writeFileSync(path.join(dir, "unrelated.txt"), "x");

  const removed = cleanupPartialOutput(outputPath);
  assert.equal(existsSync(outputPath), false);
  assert.equal(existsSync(`${outputPath}.part`), false);
  assert.equal(existsSync(`${outputPath}.temp.wav`), false);
  assert.equal(existsSync(path.join(dir, "unrelated.txt")), true);
  assert.equal(removed.length, 3);
});

/* --------------------------------------------------------- adapter wiring */

const YOUTUBE_INFO = {
  id: "dQw4w9WgXcQ",
  title: "A public YouTube VOD",
  duration: 90,
  is_live: false,
  availability: "public",
};

function runnerReturning(info: unknown): YtDlpRunner {
  return {
    async probe() {
      return info;
    },
  };
}

function passthroughFetcher(): YtDlpFetcher {
  return {
    async fetch(request) {
      return {
        audioPath: request.outputPath,
        startSec: request.startSec,
        endSec: request.endSec,
        durationSec: request.endSec - request.startSec,
        channels: 1,
        sampleRateHz: 16_000,
      };
    },
  };
}

test("a fetcher-only adapter can plan and fetch without a probe runner", async () => {
  const registry = createSourceRegistry([
    createYouTubeAdapter({ fetcher: passthroughFetcher() }),
  ]);
  assert.deepEqual(registry.capabilities("YOUTUBE"), {
    probe: false,
    range: true,
    chatReplay: false,
  });

  const result = await registry.fetchRange("YOUTUBE", request("/tmp"));
  assert.equal(result.channels, 1);
});

test("the registry refuses fetch on a plan-only adapter", async () => {
  const registry = createSourceRegistry([
    createYouTubeAdapter({ runner: runnerReturning(YOUTUBE_INFO) }),
  ]);
  await assert.rejects(
    () => registry.fetchRange("YOUTUBE", request("/tmp")),
    UnsupportedCapabilityError,
  );
});

test("the registry re-validates a fetched range from the adapter", async () => {
  const badDuration = createSourceRegistry([
    createYouTubeAdapter({
      fetcher: {
        async fetch(request) {
          return {
            audioPath: request.outputPath,
            startSec: request.startSec,
            endSec: request.endSec,
            durationSec: 1,
            channels: 1,
            sampleRateHz: 16_000,
          };
        },
      },
    }),
  ]);
  await assert.rejects(
    () => badDuration.fetchRange("YOUTUBE", request("/tmp")),
    RangeVerificationError,
  );

  const badFormat = createSourceRegistry([
    createYouTubeAdapter({
      fetcher: {
        async fetch(request) {
          return {
            audioPath: request.outputPath,
            startSec: request.startSec,
            endSec: request.endSec,
            durationSec: 10,
            channels: 2,
            sampleRateHz: 16_000,
          };
        },
      },
    }),
  ]);
  await assert.rejects(
    () => badFormat.fetchRange("YOUTUBE", request("/tmp")),
    AudioVerificationError,
  );
});

test("a private fetch failure is classified by the adapter", async (t) => {
  const { fetcher, dir } = makeFetcher(t, {
    env: { FAKE_YTDLP_MODE: "private" },
  });
  const registry = createSourceRegistry([
    createYouTubeAdapter({ fetcher }),
  ]);

  await assert.rejects(
    () => registry.fetchRange("YOUTUBE", request(dir)),
    (error: unknown) =>
      error instanceof SourceRejectedError && error.code === "PRIVATE",
  );
});

test("a configured Twitch chat port declares chatReplay and counts windows", async () => {
  const registry = createSourceRegistry([
    createTwitchAdapter({
      runner: runnerReturning({ ...YOUTUBE_INFO, id: "123456789" }),
      chatFetcher: {
        async fetchReplay() {
          return {
            comments: [
              { content_offset_seconds: 0 },
              { content_offset_seconds: 9.999 },
              { content_offset_seconds: 10 },
              { content_offset_seconds: 19.5 },
              { content_offset_seconds: 20 },
            ],
          };
        },
      },
    }),
  ]);

  assert.deepEqual(registry.capabilities("TWITCH"), {
    probe: true,
    range: true,
    chatReplay: true,
  });

  const counts = await registry.fetchChat("TWITCH", {
    sourceId: "source-1",
    sourceUrl: "https://www.twitch.tv/videos/123456789",
    windows: [
      { startSec: 0, endSec: 10 },
      { startSec: 10, endSec: 20 },
    ],
  });
  assert.deepEqual(counts, [2, 2]);
});

test("a missing or failed chat replay is null, never a failed fetch", async () => {
  for (const chatFetcher of [
    { async fetchReplay() { return null; } },
    { async fetchReplay() { throw new Error("network"); } },
  ]) {
    const registry = createSourceRegistry([
      createTwitchAdapter({
        runner: runnerReturning({ ...YOUTUBE_INFO, id: "123456789" }),
        chatFetcher,
      }),
    ]);
    const counts = await registry.fetchChat("TWITCH", {
      sourceId: "source-1",
      sourceUrl: "https://www.twitch.tv/videos/123456789",
      windows: [{ startSec: 0, endSec: 10 }],
    });
    assert.equal(counts, null);
  }
});

test("chat is refused without a port and bad windows are refused first", async () => {
  const withoutChat = createSourceRegistry([
    createTwitchAdapter({
      runner: runnerReturning({ ...YOUTUBE_INFO, id: "123456789" }),
    }),
  ]);
  await assert.rejects(
    () =>
      withoutChat.fetchChat("TWITCH", {
        sourceId: "source-1",
        sourceUrl: "https://www.twitch.tv/videos/123456789",
        windows: [{ startSec: 0, endSec: 10 }],
      }),
    UnsupportedCapabilityError,
  );

  const withChat = createSourceRegistry([
    createTwitchAdapter({
      runner: runnerReturning({ ...YOUTUBE_INFO, id: "123456789" }),
      chatFetcher: { async fetchReplay() { return { comments: [] }; } },
    }),
  ]);
  await assert.rejects(
    () =>
      withChat.fetchChat("TWITCH", {
        sourceId: "source-1",
        sourceUrl: "https://www.twitch.tv/videos/123456789",
        windows: [{ startSec: 10, endSec: 10 }],
      }),
    RangeRequestError,
  );
});
