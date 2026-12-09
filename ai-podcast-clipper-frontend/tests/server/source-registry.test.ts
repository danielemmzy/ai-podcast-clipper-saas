/**
 * The composition root: what URL ingestion looks like in each configuration.
 *
 * These tests never spawn yt-dlp and never touch the network. The binary and
 * FFmpeg pairs are real files inside a temporary directory, so the resolvers do
 * the same filesystem work they do in production.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createProductionSourceRegistry,
  resolveUrlIngestionConfig,
} from "../../src/server/source-registry.ts";
import { UnsupportedCapabilityError } from "../../src/lib/sources/types.ts";

const PLATFORM = process.platform;
const YTDLP_NAME = PLATFORM === "win32" ? "yt-dlp.exe" : "yt-dlp";
const FFMPEG_NAME = PLATFORM === "win32" ? "ffmpeg.exe" : "ffmpeg";
const FFPROBE_NAME = PLATFORM === "win32" ? "ffprobe.exe" : "ffprobe";

interface Tree {
  root: string;
  binary: string;
  ffmpegDir: string;
  cleanup: () => void;
}

/** A throwaway tree that looks exactly like the repository layout. */
function makeTree(options: { binary?: boolean; ffmpeg?: boolean } = {}): Tree {
  const root = mkdtempSync(join(tmpdir(), "source-registry-"));
  const ytdlpDir = join(root, "tools", "yt-dlp");
  const ffmpegDir = join(root, "tools", "ffmpeg");
  mkdirSync(ytdlpDir, { recursive: true });
  mkdirSync(ffmpegDir, { recursive: true });

  const binary = join(ytdlpDir, YTDLP_NAME);
  if (options.binary !== false) writeFileSync(binary, "stub");
  if (options.ffmpeg !== false) {
    writeFileSync(join(ffmpegDir, FFMPEG_NAME), "stub");
    writeFileSync(join(ffmpegDir, FFPROBE_NAME), "stub");
  }

  return {
    root,
    binary,
    ffmpegDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("a missing binary disables URL ingestion with a readable reason", () => {
  const tree = makeTree({ binary: false });
  try {
    const config = resolveUrlIngestionConfig({
      env: {},
      startDir: tree.root,
      platform: PLATFORM,
    });
    assert.equal(config.enabled, false);
    assert.equal(config.binaryPath, null);
    assert.match(config.reason, /yt-dlp/i);
    // Never a credential, even in a failure message.
    assert.doesNotMatch(config.reason, /token|secret|key=/i);
  } finally {
    tree.cleanup();
  }
});

test("a missing FFmpeg pair disables URL ingestion even with a binary", () => {
  const tree = makeTree({ ffmpeg: false });
  try {
    const config = resolveUrlIngestionConfig({
      env: {},
      startDir: tree.root,
      platform: PLATFORM,
    });
    assert.equal(config.enabled, false);
    assert.match(config.reason, /ffmpeg/i);
  } finally {
    tree.cleanup();
  }
});

test("the kill switch wins over a complete installation", () => {
  const tree = makeTree();
  try {
    const config = resolveUrlIngestionConfig({
      env: { URL_INGESTION_ENABLED: "false" },
      startDir: tree.root,
      platform: PLATFORM,
    });
    assert.equal(config.enabled, false);
    assert.match(config.reason, /URL_INGESTION_ENABLED/);
  } finally {
    tree.cleanup();
  }
});

test("a complete installation enables probe and range, and chat stays off without a Client-ID", () => {
  const tree = makeTree();
  try {
    const { registry, config } = createProductionSourceRegistry({
      env: {},
      startDir: tree.root,
      platform: PLATFORM,
    });

    assert.equal(config.enabled, true);
    assert.equal(config.chatReplay, false);
    assert.match(config.reason, /chat replay/i);

    for (const kind of ["YOUTUBE", "TWITCH"] as const) {
      const capabilities = registry.capabilities(kind);
      assert.equal(capabilities.probe, true, `${kind} probe`);
      assert.equal(capabilities.range, true, `${kind} range`);
      assert.equal(capabilities.chatReplay, false, `${kind} chat`);
    }
    // Uploads never depend on a binary: they are verified by HEAD, so probe is
    // deliberately false and range (the local read) is true.
    assert.deepEqual(registry.capabilities("UPLOAD"), {
      probe: false,
      range: true,
      chatReplay: false,
    });
    assert.deepEqual(
      [...registry.kinds()].sort(),
      ["TWITCH", "UPLOAD", "YOUTUBE"],
    );
  } finally {
    tree.cleanup();
  }
});

test("a Client-ID turns chat replay on for Twitch only", () => {
  const tree = makeTree();
  try {
    const { registry, config } = createProductionSourceRegistry({
      env: { TWITCH_CLIENT_ID: "abcdefghijklmnopqrstuvwxyz0123" },
      startDir: tree.root,
      platform: PLATFORM,
    });

    assert.equal(config.enabled, true);
    assert.equal(config.chatReplay, true);
    assert.equal(registry.capabilities("TWITCH").chatReplay, true);
    // YouTube has no chat replay port at all.
    assert.equal(registry.capabilities("YOUTUBE").chatReplay, false);
    // The reason must never echo the value it was built from.
    assert.doesNotMatch(config.reason, /abcdefghijklmnopqrstuvwxyz0123/);
  } finally {
    tree.cleanup();
  }
});

test("a disabled registry still refuses a URL probe with a typed error", async () => {
  const tree = makeTree({ binary: false });
  try {
    const { registry } = createProductionSourceRegistry({
      env: {},
      startDir: tree.root,
      platform: PLATFORM,
    });

    // The kind is still recognised, so the refusal carries the resolver reason
    // instead of pretending Twitch is an unknown kind.
    assert.deepEqual(
      [...registry.kinds()].sort(),
      ["TWITCH", "UPLOAD", "YOUTUBE"],
    );
    await assert.rejects(
      () =>
        registry.probe({
          kind: "TWITCH",
          url: "https://www.twitch.tv/videos/2929918154",
        }),
      (error: unknown) => {
        assert.ok(error instanceof UnsupportedCapabilityError);
        assert.match(error.message, /yt-dlp/i);
        return true;
      },
    );
  } finally {
    tree.cleanup();
  }
});

test("an enabled registry refuses a malformed VOD id before any spawn", async () => {
  const tree = makeTree();
  try {
    const { registry } = createProductionSourceRegistry({
      env: {},
      startDir: tree.root,
      platform: PLATFORM,
    });

    // The stub binary would exit non-zero if it were ever executed; the parse
    // failure must happen first, so this test passes without a real yt-dlp.
    await assert.rejects(() =>
      registry.probe({ kind: "TWITCH", url: "https://www.twitch.tv/videos/abc" }),
    );
  } finally {
    tree.cleanup();
  }
});
