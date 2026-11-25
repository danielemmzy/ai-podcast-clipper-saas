import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { measureFreeBytes } from "../../src/lib/pipeline/disk-space.ts";
import { preflightDisk } from "../../src/lib/pipeline/disk.ts";
import { resolveTool } from "../../src/lib/pipeline/tools.ts";
import { runFfmpeg } from "../../src/server/ffmpeg-run.ts";
import { probeFile } from "../../src/server/ffprobe.ts";
import { RenderSlot, renderClip } from "../../src/server/render.ts";
import type { RenderProgress } from "../../src/server/ffmpeg-run.ts";

/**
 * The only test that runs a real encoder. Everything else uses a scripted
 * process; this one proves the argv the plan produces is accepted by the pinned
 * FFmpeg build and that the output really is 1080x1920 with both streams.
 *
 * The fixture is synthesised locally with lavfi — nothing is downloaded.
 */

const FFMPEG = resolveTool("ffmpeg");
const FFPROBE = resolveTool("ffprobe");

function makeFixture(dir: string): string {
  const file = path.join(dir, "fixture.mp4");
  return file;
}

test("a synthetic fixture renders to a verified 1080x1920 clip", async (t) => {
  const free = measureFreeBytes(process.cwd()).bytes;
  const verdict = preflightDisk({ stage: "render", freeBytes: free });
  if (!verdict.ok) {
    t.skip(`disk gate refused the real render: ${verdict.message}`);
    return;
  }

  const root = mkdtempSync(path.join(tmpdir(), "clipper-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const fixture = makeFixture(root);
  await runFfmpeg({
    command: FFMPEG.path,
    args: [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x1a1a1a:s=640x360:r=30:d=3",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=3",
      "-shortest",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-ac",
      "2",
      fixture,
    ],
    timeoutMs: 60_000,
    expectedDurationSec: 3,
  });

  assert.ok(existsSync(fixture));
  const sourceProbe = await probeFile(fixture, { ffprobe: FFPROBE });
  assert.equal(sourceProbe.hasVideo, true);
  assert.equal(sourceProbe.hasAudio, true);

  const progress: RenderProgress[] = [];
  const outcome = await renderClip(
    {
      renderId: "fixture-render",
      request: {
        sourceId: "fixture",
        candidateId: "fixture-candidate",
        startSec: 0,
        endSec: 3,
        width: 1080,
        height: 1920,
        captions: [],
      },
      sourcePath: fixture,
      onProgress: (entry) => progress.push(entry),
    },
    {
      projectRoot: root,
      freeBytes: () => free,
      ffmpeg: FFMPEG,
      ffprobe: FFPROBE,
      slot: new RenderSlot(),
      timeoutMs: 120_000,
    },
  );

  assert.equal(outcome.width, 1080);
  assert.equal(outcome.height, 1920);
  assert.ok(
    Math.abs(outcome.durationSec - 3) <= 0.2,
    `duration ${outcome.durationSec} should be within 0.2 s of 3`,
  );
  assert.ok(outcome.bytes > 1_000);
  assert.equal(statSync(outcome.outputPath).size, outcome.bytes);

  // The probe is the same gate the pipeline applies before completion.
  assert.equal(outcome.probe.hasVideo, true);
  assert.equal(outcome.probe.hasAudio, true);
  assert.equal(outcome.probe.videoCodec, "h264");
  assert.equal(outcome.probe.audioCodec, "aac");
  assert.match(outcome.probe.formatName ?? "", /mp4/);

  assert.ok(progress.length > 0, "progress must be observable during the encode");
  assert.ok(progress.some((entry) => entry.seconds > 0));
});
