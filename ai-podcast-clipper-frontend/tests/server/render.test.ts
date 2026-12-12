import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { RenderRequest } from "../../src/lib/contracts.ts";
import { FontMissingError } from "../../src/lib/pipeline/fonts.ts";
import { ToolMissingError } from "../../src/lib/pipeline/tools.ts";
import type { ResolvedTool } from "../../src/lib/pipeline/tools.ts";
import { RenderVerificationError } from "../../src/server/ffprobe.ts";
import {
  RenderAbortedError,
  RenderBusyError,
  RenderDiskError,
  RenderSlot,
  renderClip,
} from "../../src/server/render.ts";
import { FfmpegError } from "../../src/server/ffmpeg-run.ts";
import { makeFakeProcess, scriptedSpawn } from "../support/fake-process.ts";

const FFMPEG: ResolvedTool = { name: "ffmpeg", path: "C:\\tools\\ffmpeg.exe", source: "project" };
const FFPROBE: ResolvedTool = { name: "ffprobe", path: "C:\\tools\\ffprobe.exe", source: "project" };

function request(overrides: Partial<RenderRequest> = {}): RenderRequest {
  return {
    sourceId: "source-1",
    candidateId: "candidate-1",
    startSec: 100,
    endSec: 130,
    width: 1080,
    height: 1920,
    captions: [],
    ...overrides,
  };
}

function probeJson(durationSec: number, width = 1080, height = 1920): string {
  return JSON.stringify({
    streams: [
      { codec_type: "video", codec_name: "h264", width, height },
      { codec_type: "audio", codec_name: "aac" },
    ],
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: String(durationSec) },
  });
}

/** A spawn script that behaves like ffmpeg then ffprobe. */
function successScript(outputBytes = 2_048, durationSec = 30) {
  return scriptedSpawn([
    (call) => {
      const output = call.args.at(-1);
      if (output === undefined) throw new Error("no output path");
      writeFileSync(output, Buffer.alloc(outputBytes, 1));
      return makeFakeProcess({
        stdout: "out_time=00:00:30.000000\nprogress=end\n",
      });
    },
    () => makeFakeProcess({ stdout: probeJson(durationSec) }),
  ]);
}

interface Fixture {
  root: string;
  cleanup: () => void;
}

function fixture(t: TestContext): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), "clipper-render-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("a second concurrent render is rejected instead of queued or interleaved", async (t) => {
  const { root } = fixture(t);
  const slot = new RenderSlot();
  const scripted = successScript();

  slot.tryAcquire();
  await assert.rejects(
    () =>
      renderClip(
        { renderId: "job-busy", request: request(), sourcePath: "source.mp4" },
        {
          projectRoot: root,
          freeBytes: () => 4 * 1024 ** 3,
          ffmpeg: FFMPEG,
          ffprobe: FFPROBE,
          spawnFn: scripted.spawn,
          slot,
        },
      ),
    RenderBusyError,
  );

  assert.equal(scripted.calls.length, 0, "no encoder may start while the slot is held");
  slot.release();
});

test("the slot is released after a failure, so the next clip can run", async (t) => {
  const { root } = fixture(t);
  const slot = new RenderSlot();
  const failing = scriptedSpawn([
    () => makeFakeProcess({ stderr: "boom", exit: { code: 1, signal: null } }),
  ]);

  await assert.rejects(
    () =>
      renderClip(
        { renderId: "job-release", request: request(), sourcePath: "source.mp4" },
        {
          projectRoot: root,
          freeBytes: () => 4 * 1024 ** 3,
          ffmpeg: FFMPEG,
          ffprobe: FFPROBE,
          spawnFn: failing.spawn,
          slot,
        },
      ),
    FfmpegError,
  );

  assert.equal(slot.busy, false);
});

test("a disk-short render is refused before FFmpeg is spawned", async (t) => {
  const { root } = fixture(t);
  const scripted = successScript();

  await assert.rejects(
    () =>
      renderClip(
        { renderId: "job-disk", request: request(), sourcePath: "source.mp4" },
        {
          projectRoot: root,
          freeBytes: () => 1024 * 1024,
          ffmpeg: FFMPEG,
          ffprobe: FFPROBE,
          spawnFn: scripted.spawn,
          slot: new RenderSlot(),
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof RenderDiskError);
      assert.equal(error.verdict.gated, true);
      assert.ok(error.verdict.shortfallBytes > 0);
      return true;
    },
  );

  assert.equal(scripted.calls.length, 0);
  assert.equal(existsSync(path.join(root, ".tmp", "render", "job-disk")), false);
});

test("a missing FFmpeg binary is reported, never silently skipped", async (t) => {
  const { root } = fixture(t);

  await assert.rejects(
    () =>
      renderClip(
        { renderId: "job-tool", request: request(), sourcePath: "source.mp4" },
        {
          projectRoot: root,
          freeBytes: () => 4 * 1024 ** 3,
          env: { FFMPEG_PATH: "C:\\nope\\ffmpeg.exe" },
          slot: new RenderSlot(),
        },
      ),
    ToolMissingError,
  );
});

test("captions without the Anton font fail loudly before spawning", async (t) => {
  const { root } = fixture(t);
  const scripted = successScript();

  await assert.rejects(
    () =>
      renderClip(
        {
          renderId: "job-font",
          request: request({ captions: [{ text: "hello world", startSec: 100, endSec: 101 }] }),
          sourcePath: "source.mp4",
        },
        {
          projectRoot: root,
          freeBytes: () => 4 * 1024 ** 3,
          ffmpeg: FFMPEG,
          ffprobe: FFPROBE,
          spawnFn: scripted.spawn,
          env: {},
          slot: new RenderSlot(),
        },
      ),
    FontMissingError,
  );

  assert.equal(scripted.calls.length, 0);
});

test("a successful render returns a verified clip and writes its captions", async (t) => {
  const { root } = fixture(t);
  const scripted = successScript(4_096, 30);

  const outcome = await renderClip(
    {
      renderId: "job-ok",
      request: request({
        captions: [{ text: "five words is the limit", startSec: 100, endSec: 102 }],
      }),
      sourcePath: "C:\\media\\source.mp4",
    },
    {
      projectRoot: root,
      freeBytes: () => 4 * 1024 ** 3,
      ffmpeg: FFMPEG,
      ffprobe: FFPROBE,
      spawnFn: scripted.spawn,
      env: {},
      resolveFont: () => ({
        family: "Anton",
        path: "C:\\fonts\\Anton-Regular.ttf",
        dir: "C:\\fonts",
        fallback: false,
      }),
      slot: new RenderSlot(),
    },
  );

  assert.equal(outcome.width, 1080);
  assert.equal(outcome.height, 1920);
  assert.equal(outcome.durationSec, 30);
  assert.equal(outcome.bytes, 4_096);
  assert.equal(outcome.renderDir, path.join(root, ".tmp", "render", "job-ok"));
  assert.ok(outcome.captionsPath !== null && existsSync(outcome.captionsPath));

  const ass = readFileSync(outcome.captionsPath!, "utf8");
  assert.match(ass, /Dialogue: 0,0:00:00\.00,0:00:02\.00/);
  // The face is part of the outcome, so a clip can be described truthfully.
  assert.deepEqual(outcome.captionFont, {
    family: "Anton",
    fallback: false,
    file: "Anton-Regular.ttf",
  });

  // ffmpeg then ffprobe, in that order.
  assert.equal(scripted.calls.length, 2);
  assert.equal(scripted.calls[0]!.command, FFMPEG.path);
  assert.equal(scripted.calls[1]!.command, FFPROBE.path);

  const filter = scripted.calls[0]!.args[scripted.calls[0]!.args.indexOf("-vf") + 1] ?? "";
  assert.match(filter, /subtitles=filename=/);
  // Escaping the drive colon alone is not enough: the value must also be
  // quoted, or FFmpeg consumes `C:` and then hunts for an option name in the
  // rest of the path. Verified against the pinned build.
  assert.match(filter, /fontsdir='C\\:\/fonts'/);
});

test("an explicitly configured fallback face is burned and reported as a fallback", async (t) => {
  const { root } = fixture(t);
  const scripted = successScript(4_096, 30);

  const outcome = await renderClip(
    {
      renderId: "job-fallback",
      request: request({
        captions: [{ text: "a fallback face", startSec: 100, endSec: 102 }],
      }),
      sourcePath: "C:\\media\\source.mp4",
    },
    {
      projectRoot: root,
      freeBytes: () => 4 * 1024 ** 3,
      ffmpeg: FFMPEG,
      ffprobe: FFPROBE,
      spawnFn: scripted.spawn,
      env: {},
      resolveFont: () => ({
        family: "Impact",
        path: "C:\\Windows\\Fonts\\impact.ttf",
        dir: "C:\\Windows\\Fonts",
        fallback: true,
      }),
      slot: new RenderSlot(),
    },
  );

  assert.deepEqual(outcome.captionFont, {
    family: "Impact",
    fallback: true,
    file: "impact.ttf",
  });
  const ass = readFileSync(outcome.captionsPath!, "utf8");
  assert.match(ass, /Impact/);
});

test("a render whose output fails probing is an error, and the directory is kept", async (t) => {
  const { root } = fixture(t);
  const scripted = scriptedSpawn([
    (call) => {
      const output = call.args.at(-1);
      if (output === undefined) throw new Error("no output path");
      writeFileSync(output, "tiny");
      return makeFakeProcess({});
    },
    () => makeFakeProcess({ stdout: probeJson(30, 720, 1280) }),
  ]);

  await assert.rejects(
    () =>
      renderClip(
        { renderId: "job-verify", request: request(), sourcePath: "source.mp4" },
        {
          projectRoot: root,
          freeBytes: () => 4 * 1024 ** 3,
          ffmpeg: FFMPEG,
          ffprobe: FFPROBE,
          spawnFn: scripted.spawn,
          slot: new RenderSlot(),
        },
      ),
    RenderVerificationError,
  );

  const dir = path.join(root, ".tmp", "render", "job-verify");
  assert.ok(existsSync(path.join(dir, "FAILED.txt")), "the failure note is evidence");
});

test("an ffmpeg failure leaves a FAILED.txt naming the cause", async (t) => {
  const { root } = fixture(t);
  const scripted = scriptedSpawn([
    () => makeFakeProcess({ stderr: "Unknown encoder", exit: { code: 1, signal: null } }),
  ]);

  await assert.rejects(
    () =>
      renderClip(
        { renderId: "job-fail", request: request(), sourcePath: "source.mp4" },
        {
          projectRoot: root,
          freeBytes: () => 4 * 1024 ** 3,
          ffmpeg: FFMPEG,
          ffprobe: FFPROBE,
          spawnFn: scripted.spawn,
          slot: new RenderSlot(),
        },
      ),
    FfmpegError,
  );

  const note = readFileSync(path.join(root, ".tmp", "render", "job-fail", "FAILED.txt"), "utf8");
  assert.match(note, /FfmpegError/);
  assert.match(note, /Unknown encoder/);
});

test("an already-aborted signal never starts an encoder", async (t) => {
  const { root } = fixture(t);
  const scripted = successScript();
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () =>
      renderClip(
        {
          renderId: "job-abort",
          request: request(),
          sourcePath: "source.mp4",
          signal: controller.signal,
        },
        {
          projectRoot: root,
          freeBytes: () => 4 * 1024 ** 3,
          ffmpeg: FFMPEG,
          ffprobe: FFPROBE,
          spawnFn: scripted.spawn,
          slot: new RenderSlot(),
        },
      ),
    RenderAbortedError,
  );

  assert.equal(scripted.calls.length, 0);
});

test("an invalid render id is refused without acquiring the slot", async (t) => {
  const { root } = fixture(t);
  const slot = new RenderSlot();

  await assert.rejects(
    () =>
      renderClip(
        { renderId: "../escape", request: request(), sourcePath: "source.mp4" },
        {
          projectRoot: root,
          freeBytes: () => 4 * 1024 ** 3,
          ffmpeg: FFMPEG,
          ffprobe: FFPROBE,
          slot,
        },
      ),
    /invalid render id/,
  );

  assert.equal(slot.busy, false, "a rejected id must not leak the slot");
});
