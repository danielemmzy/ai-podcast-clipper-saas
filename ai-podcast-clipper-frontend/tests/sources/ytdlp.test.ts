import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  RangeRequestError,
  SourceRejectedError,
  YtDlpError,
  YtDlpInfoError,
  YtDlpMissingError,
  buildYtDlpProbeArgs,
  buildYtDlpRangeArgs,
  classifyYtDlpFailure,
  createSpawnYtDlpRunner,
  formatSectionSeconds,
  parseYtDlpInfo,
  resolveYtDlpBinary,
  toSourceMeta,
  ytDlpExecutableName,
} from "../../src/lib/sources/index.ts";

/* -------------------------------------------------------------------- info */

const FULL_INFO = {
  id: "dQw4w9WgXcQ",
  title: "  A public VOD  ",
  duration: 5_400,
  width: 1920,
  height: 1080,
  fps: 30,
  filesize_approx: 1_500_000_000,
  thumbnail: "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
  language: "en",
  is_live: false,
  live_status: "was_live",
  availability: "public",
  has_drm: false,
  formats: [{ height: 1080, has_drm: false }],
};

test("a JSON array or scalar is not usable metadata", () => {
  assert.throws(() => parseYtDlpInfo([]), YtDlpInfoError);
  assert.throws(() => parseYtDlpInfo("{}"), YtDlpInfoError);
  assert.throws(() => parseYtDlpInfo(null), YtDlpInfoError);
});

test("wrongly typed fields are dropped, never coerced", () => {
  const info = parseYtDlpInfo({
    id: 42,
    title: 42,
    duration: "5400",
    width: -1,
    height: 0,
    fps: 0,
    filesize: 1.5,
    filesize_approx: -3,
    thumbnail: "ftp://example.com/thumb.jpg",
    language: "e",
    is_live: "yes",
    live_status: 7,
    availability: false,
    has_drm: "true",
    formats: [null, "nope", { height: 720, has_drm: "yes" }],
  });

  assert.deepEqual(info, { formats: [{ height: 720 }] });
});

test("a full yt-dlp object maps to SourceMeta without inventing values", () => {
  const meta = toSourceMeta("YOUTUBE", FULL_INFO, "fallback-id");

  assert.deepEqual(meta, {
    kind: "YOUTUBE",
    providerId: "dQw4w9WgXcQ",
    title: "A public VOD",
    durationSec: 5_400,
    width: 1920,
    height: 1080,
    fps: 30,
    sizeBytes: 1_500_000_000,
    thumbnailUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
    language: "en",
    isLive: false,
    isPrivate: false,
    requiresAuth: false,
    hasDrm: false,
  });
});

test("the provider id falls back to the URL id and info.id wins when present", () => {
  const withoutId = { ...FULL_INFO, id: undefined };
  assert.equal(
    toSourceMeta("YOUTUBE", withoutId, "from-url").providerId,
    "from-url",
  );
  assert.equal(
    toSourceMeta("YOUTUBE", FULL_INFO, "from-url").providerId,
    "dQw4w9WgXcQ",
  );
});

test("a missing title or duration is a typed refusal, not a zero-length clip", () => {
  for (const broken of [
    { ...FULL_INFO, title: "" },
    { ...FULL_INFO, title: undefined },
    { ...FULL_INFO, duration: 0 },
    { ...FULL_INFO, duration: undefined },
  ]) {
    assert.throws(
      () => toSourceMeta("YOUTUBE", broken),
      (error: unknown) =>
        error instanceof SourceRejectedError && error.code === "UNKNOWN",
    );
  }
});

test("live status includes an unfinished post-live VOD", () => {
  const cases: Array<[string, boolean]> = [
    ["is_live", true],
    ["is_upcoming", true],
    ["post_live", true],
    ["was_live", false],
    ["not_live", false],
  ];
  for (const [liveStatus, expected] of cases) {
    const meta = toSourceMeta("YOUTUBE", {
      ...FULL_INFO,
      is_live: false,
      live_status: liveStatus,
    });
    assert.equal(meta.isLive, expected, liveStatus);
  }
  assert.equal(
    toSourceMeta("YOUTUBE", { ...FULL_INFO, is_live: true }).isLive,
    true,
  );
});

test("availability maps to private, auth-required, or public", () => {
  const cases: Array<[string, { isPrivate: boolean; requiresAuth: boolean }]> =
    [
      ["private", { isPrivate: true, requiresAuth: false }],
      ["premium", { isPrivate: false, requiresAuth: true }],
      ["subscriber_only", { isPrivate: false, requiresAuth: true }],
      ["needs_auth", { isPrivate: false, requiresAuth: true }],
      ["members_only", { isPrivate: false, requiresAuth: true }],
      ["public", { isPrivate: false, requiresAuth: false }],
      ["unlisted", { isPrivate: false, requiresAuth: false }],
    ];
  for (const [availability, expected] of cases) {
    const meta = toSourceMeta("YOUTUBE", { ...FULL_INFO, availability });
    assert.equal(meta.isPrivate, expected.isPrivate, availability);
    assert.equal(meta.requiresAuth, expected.requiresAuth, availability);
  }
});

test("DRM is reported from the top level, the alternate key and any format", () => {
  assert.equal(
    toSourceMeta("YOUTUBE", { ...FULL_INFO, has_drm: true }).hasDrm,
    true,
  );
  assert.equal(
    toSourceMeta("YOUTUBE", { ...FULL_INFO, _has_drm: true }).hasDrm,
    true,
  );
  assert.equal(
    toSourceMeta("YOUTUBE", {
      ...FULL_INFO,
      formats: [{ has_drm: true }],
    }).hasDrm,
    true,
  );
});

test("a non-http thumbnail and an overlong language are omitted", () => {
  const meta = toSourceMeta("YOUTUBE", {
    ...FULL_INFO,
    thumbnail: "javascript:alert(1)",
    language: "x".repeat(17),
  });
  assert.equal(meta.thumbnailUrl, undefined);
  assert.equal(meta.language, undefined);
});

/* --------------------------------------------------------------- rejection */

test("yt-dlp failure text maps to the same typed codes as a probe result", () => {
  const cases: Array<[string, string]> = [
    ["ERROR: Private video. Sign in if you've been granted access", "PRIVATE"],
    [
      "ERROR: Join this channel to get access to members-only content",
      "AUTH_REQUIRED",
    ],
    ["ERROR: This live event will begin in 3 hours", "LIVE"],
    ["ERROR: This video is DRM protected", "DRM"],
    ["ERROR: HTTP Error 403: Forbidden", "PRIVATE"],
    ["ERROR: Video unavailable", "UNKNOWN"],
  ];
  for (const [message, code] of cases) {
    const rejection = classifyYtDlpFailure(message);
    assert.equal(rejection?.code, code, message);
  }
});

test("an unrecognised failure is not turned into a rejection", () => {
  assert.equal(classifyYtDlpFailure("ERROR: network is unreachable"), null);
  assert.equal(classifyYtDlpFailure(""), null);
});

/* -------------------------------------------------------------------- argv */

const VIDEO_URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";

test("the probe argv is explicit and puts the URL last", () => {
  assert.deepEqual(buildYtDlpProbeArgs(VIDEO_URL), [
    "-J",
    "--no-playlist",
    "--no-warnings",
    "--ignore-config",
    VIDEO_URL,
  ]);
  assert.throws(
    () => buildYtDlpProbeArgs("ftp://example.com/v"),
    RangeRequestError,
  );
  assert.throws(() => buildYtDlpProbeArgs("not a url"), RangeRequestError);
});

test("section seconds never use exponent notation", () => {
  assert.equal(formatSectionSeconds(0), "0");
  assert.equal(formatSectionSeconds(600), "600");
  assert.equal(formatSectionSeconds(600.5), "600.5");
  assert.equal(formatSectionSeconds(600.0004), "600");
  assert.equal(formatSectionSeconds(0.125), "0.125");
  assert.throws(() => formatSectionSeconds(-1), RangeRequestError);
  assert.throws(() => formatSectionSeconds(Number.NaN), RangeRequestError);
});

test("the range argv encodes the ticket: audio, mono 16 kHz, forced keyframes", () => {
  const args = buildYtDlpRangeArgs({
    url: VIDEO_URL,
    startSec: 600,
    endSec: 1_200,
    outputPath: "C:\\media\\chunk.wav",
  });

  assert.deepEqual(args, [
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
    "*600-1200",
    "-o",
    "C:\\media\\chunk.wav",
    VIDEO_URL,
  ]);
});

test("an unusable range is refused before a process is spawned", () => {
  const base = {
    url: VIDEO_URL,
    startSec: 600,
    endSec: 1_200,
    outputPath: "out.wav",
  };
  for (const broken of [
    { ...base, startSec: -1 },
    { ...base, endSec: 600 },
    { ...base, endSec: Number.NaN },
    { ...base, outputPath: "  " },
  ]) {
    assert.throws(() => buildYtDlpRangeArgs(broken), RangeRequestError);
  }
});

/* ------------------------------------------------------------------ binary */

test("the executable name follows the platform", () => {
  assert.equal(ytDlpExecutableName("win32"), "yt-dlp.exe");
  assert.equal(ytDlpExecutableName("linux"), "yt-dlp");
});

test("resolveYtDlpBinary honours the override, the project directory and PATH", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ytdlp-resolve-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const override = path.join(root, "custom-ytdlp.exe");
  writeFileSync(override, "fake");
  assert.equal(
    resolveYtDlpBinary({
      env: { YTDLP_PATH: override },
      startDir: root,
      platform: "win32",
    }),
    override,
  );

  const project = path.join(root, "tools", "yt-dlp");
  mkdirSync(project, { recursive: true });
  const projectBinary = path.join(project, "yt-dlp.exe");
  writeFileSync(projectBinary, "fake");
  const work = path.join(root, "work");
  mkdirSync(work);
  assert.equal(
    resolveYtDlpBinary({ env: {}, startDir: work, platform: "win32" }),
    projectBinary,
  );

  const empty = mkdtempSync(path.join(tmpdir(), "ytdlp-none-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const bin = path.join(empty, "bin");
  mkdirSync(bin);
  const pathBinary = path.join(bin, "yt-dlp.exe");
  writeFileSync(pathBinary, "fake");
  assert.equal(
    resolveYtDlpBinary({
      env: { PATH: bin },
      startDir: empty,
      platform: "win32",
    }),
    pathBinary,
  );
});

test("a missing binary is a typed O-05 refusal, never an install", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ytdlp-missing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.throws(
    () => resolveYtDlpBinary({ env: {}, startDir: root, platform: "win32" }),
    (error: unknown) =>
      error instanceof YtDlpMissingError &&
      error.ticket === "O-05" &&
      /O-05/.test(error.message),
  );

  assert.throws(
    () =>
      resolveYtDlpBinary({
        env: { YTDLP_PATH: path.join(root, "absent.exe") },
        startDir: root,
        platform: "win32",
      }),
    YtDlpMissingError,
  );
});

/* --------------------------------------------------------- spawned runner */

const FAKE_SCRIPT = `const mode = process.env.FAKE_YTDLP_MODE ?? "ok";
if (mode === "private") {
  process.stderr.write("ERROR: Private video. Sign in if you've been granted access");
  process.exit(1);
}
if (mode === "garbage") {
  process.stdout.write("this is not json");
  process.exit(0);
}
if (mode === "hang") {
  setTimeout(() => {}, 60000);
} else {
  process.stdout.write(JSON.stringify({
    id: "dQw4w9WgXcQ",
    title: "Fixture",
    duration: 90,
    __argv: process.argv.slice(2),
  }));
}
`;

function fakeYtDlp(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ytdlp-fake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "fake-ytdlp.cjs");
  writeFileSync(script, FAKE_SCRIPT, "utf8");
  return script;
}

test("the spawned runner returns parsed JSON and passes the argv through", async (t) => {
  const script = fakeYtDlp(t);
  const runner = createSpawnYtDlpRunner({
    binaryPath: process.execPath,
    prefixArgs: [script],
    env: { FAKE_YTDLP_MODE: "ok" },
    timeoutMs: 5_000,
  });

  const raw = (await runner.probe(VIDEO_URL)) as Record<string, unknown>;
  assert.equal(raw.title, "Fixture");
  assert.deepEqual(raw.__argv, [
    "-J",
    "--no-playlist",
    "--no-warnings",
    "--ignore-config",
    VIDEO_URL,
  ]);
});

test("a non-zero exit carries the stderr so the adapter can classify it", async (t) => {
  const script = fakeYtDlp(t);
  const runner = createSpawnYtDlpRunner({
    binaryPath: process.execPath,
    prefixArgs: [script],
    env: { FAKE_YTDLP_MODE: "private" },
    timeoutMs: 5_000,
  });

  await assert.rejects(
    () => runner.probe(VIDEO_URL),
    (error: unknown) =>
      error instanceof YtDlpError &&
      error.exitCode === 1 &&
      /Private video/.test(error.stderr),
  );
});

test("invalid JSON is a typed failure, not an empty object", async (t) => {
  const script = fakeYtDlp(t);
  const runner = createSpawnYtDlpRunner({
    binaryPath: process.execPath,
    prefixArgs: [script],
    env: { FAKE_YTDLP_MODE: "garbage" },
    timeoutMs: 5_000,
  });

  await assert.rejects(
    () => runner.probe(VIDEO_URL),
    (error: unknown) =>
      error instanceof YtDlpError && /invalid JSON/.test(error.message),
  );
});

test("a hung process is killed at the timeout", async (t) => {
  const script = fakeYtDlp(t);
  const runner = createSpawnYtDlpRunner({
    binaryPath: process.execPath,
    prefixArgs: [script],
    env: { FAKE_YTDLP_MODE: "hang" },
    timeoutMs: 400,
  });

  await assert.rejects(
    () => runner.probe(VIDEO_URL),
    (error: unknown) => error instanceof YtDlpError && error.timedOut === true,
  );
});
