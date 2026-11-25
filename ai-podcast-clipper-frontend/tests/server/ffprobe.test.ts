import test from "node:test";
import assert from "node:assert/strict";

import {
  ProbeError,
  RenderVerificationError,
  assertVerifiedRender,
  parseProbeJson,
  probeFile,
  verifyDownloadedSegment,
  verifyRenderOutput,
} from "../../src/server/ffprobe.ts";
import type { MediaProbe } from "../../src/server/ffprobe.ts";
import { FfmpegError } from "../../src/server/ffmpeg-run.ts";
import { makeFakeProcess, scriptedSpawn } from "../support/fake-process.ts";

const MP4 = JSON.stringify({
  streams: [
    { codec_type: "video", codec_name: "h264", width: 1080, height: 1920 },
    { codec_type: "audio", codec_name: "aac" },
  ],
  format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "30.020000" },
});

function probed(overrides: Partial<MediaProbe>): MediaProbe {
  return {
    formatName: "mov,mp4,m4a,3gp,3g2,mj2",
    durationSec: 30,
    width: 1080,
    height: 1920,
    videoCodec: "h264",
    audioCodec: "aac",
    hasVideo: true,
    hasAudio: true,
    ...overrides,
  };
}

test("a correct mp4 probe is parsed, including a string duration", () => {
  const probe = parseProbeJson(MP4);
  assert.equal(probe.formatName, "mov,mp4,m4a,3gp,3g2,mj2");
  assert.equal(probe.durationSec, 30.02);
  assert.equal(probe.width, 1080);
  assert.equal(probe.height, 1920);
  assert.equal(probe.videoCodec, "h264");
  assert.equal(probe.audioCodec, "aac");
  assert.equal(probe.hasVideo, true);
  assert.equal(probe.hasAudio, true);
});

test("an audio-only probe reports no video stream", () => {
  const probe = parseProbeJson(
    JSON.stringify({
      streams: [{ codec_type: "audio", codec_name: "aac" }],
      format: { format_name: "mp4", duration: "30.0" },
    }),
  );
  assert.equal(probe.hasVideo, false);
  assert.equal(probe.hasAudio, true);
  assert.equal(probe.width, null);
});

test("a truncated file with no duration parses as unknown, not as zero", () => {
  const probe = parseProbeJson(
    JSON.stringify({
      streams: [{ codec_type: "video", codec_name: "h264", width: 1080, height: 1920 }],
      format: { format_name: "mov,mp4,m4a" },
    }),
  );
  assert.equal(probe.durationSec, null);
  assert.equal(probe.hasAudio, false);
});

test("non-JSON output is a ProbeError", () => {
  assert.throws(() => parseProbeJson("No such file or directory"), ProbeError);
});

test("a verified render has both streams, the right size, container and duration", () => {
  const verdict = verifyRenderOutput(probed({}), {
    width: 1080,
    height: 1920,
    durationSec: 30,
  });
  assert.deepEqual(verdict, { ok: true, reasons: [] });
});

test("a 0.19 s drift passes and a 0.21 s drift fails", () => {
  const expectation = { width: 1080, height: 1920, durationSec: 30 };

  assert.equal(
    verifyRenderOutput(probed({ durationSec: 30.19 }), expectation).ok,
    true,
  );

  const late = verifyRenderOutput(probed({ durationSec: 30.21 }), expectation);
  assert.equal(late.ok, false);
  assert.match(late.reasons.join(" "), /duration 30\.210 s is off/);
});

test("each defect is reported separately with the probe attached", () => {
  const broken = probed({
    width: 720,
    height: 1280,
    hasAudio: false,
    formatName: "matroska,webm",
    durationSec: 12,
  });

  const verdict = verifyRenderOutput(broken, {
    width: 1080,
    height: 1920,
    durationSec: 30,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reasons.length, 4);
  assert.match(verdict.reasons.join(" | "), /no audio stream/);
  assert.match(verdict.reasons.join(" | "), /expected 1080x1920, got 720x1280/);
  assert.match(verdict.reasons.join(" | "), /expected an mp4 container/);

  assert.throws(
    () =>
      assertVerifiedRender(broken, {
        width: 1080,
        height: 1920,
        durationSec: 30,
      }),
    (error: unknown) => {
      assert.ok(error instanceof RenderVerificationError);
      assert.equal(error.probe.width, 720);
      assert.ok(error.reasons.length === 4);
      return true;
    },
  );
});

test("a segment duration within 2 s of the request is trusted", () => {
  const ok = verifyDownloadedSegment(probed({ durationSec: 598.4 }), {
    startSec: 0,
    endSec: 600,
  });
  assert.deepEqual(ok, { ok: true, reasons: [] });
});

test("a segment that came back 10 s short is refused", () => {
  const verdict = verifyDownloadedSegment(probed({ durationSec: 590 }), {
    startSec: 0,
    endSec: 600,
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(" "), /requested 600\.0 s but got 590\.0 s/);
});

test("a segment without audio is refused even when its duration is right", () => {
  const verdict = verifyDownloadedSegment(probed({ hasAudio: false }), {
    startSec: 0,
    endSec: 30,
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(" "), /no audio stream/);
});

test("probeFile runs ffprobe and parses its stdout", async () => {
  const scripted = scriptedSpawn([
    () => makeFakeProcess({ stdout: MP4, exit: { code: 0, signal: null } }),
  ]);

  const probe = await probeFile("clip.mp4", {
    ffprobe: { name: "ffprobe", path: "C:\\tools\\ffprobe.exe", source: "project" },
    spawnFn: scripted.spawn,
  });

  assert.equal(probe.width, 1080);
  assert.equal(scripted.calls.length, 1);
  assert.equal(scripted.calls[0]!.args.at(-1), "clip.mp4");
  assert.ok(scripted.calls[0]!.args.includes("-print_format"));
});

test("a failing ffprobe surfaces as an FfmpegError with its stderr", async () => {
  const scripted = scriptedSpawn([
    () =>
      makeFakeProcess({
        stderr: "moov atom not found",
        exit: { code: 1, signal: null },
      }),
  ]);

  await assert.rejects(
    () =>
      probeFile("broken.mp4", {
        ffprobe: { name: "ffprobe", path: "ffprobe", source: "path" },
        spawnFn: scripted.spawn,
      }),
    (error: unknown) =>
      error instanceof FfmpegError && /moov atom not found/.test(error.message),
  );
});
