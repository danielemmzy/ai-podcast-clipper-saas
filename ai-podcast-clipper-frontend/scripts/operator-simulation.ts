/**
 * `npm run simulate:operator` — the composed operator flow, with a real encoder.
 *
 * It runs the same `runOperatorSimulation` the e2e test runs, but the render
 * port is the production `renderClip` against a locally synthesised 45 s
 * fixture. Nothing is downloaded, no database is touched, no B2 object is
 * written, no provider is called; the upload and presign ports are local fakes
 * and the Gemini response is scripted.
 *
 * Captions need a face. Anton is O-03 and is not installed, so this script
 * refuses with instructions rather than substituting silently. Two variables
 * make the substitute explicit:
 *
 *   CAPTION_FONT_FALLBACK_FAMILY=Impact
 *   CAPTION_FONT_FALLBACK_DIR=C:\Windows\Fonts
 *
 * The report then names the face that was actually burned.
 *
 * Exit codes: 0 the flow completed, 2 the environment refused (tools, disk,
 * font), 1 the flow itself failed.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { measureFreeBytes } from "../src/lib/pipeline/disk-space.ts";
import { preflightDisk } from "../src/lib/pipeline/disk.ts";
import { tryResolveCaptionFont } from "../src/lib/pipeline/fonts.ts";
import { resolveTool } from "../src/lib/pipeline/tools.ts";
import { runFfmpeg } from "../src/server/ffmpeg-run.ts";
import { runOperatorSimulation } from "../src/server/operator-simulation.ts";
import { renderClip } from "../src/server/render.ts";

const PROJECT_ROOT = process.cwd();
const FIXTURE_SECONDS = 45;

function refuse(message: string): never {
  console.error(`simulate:operator: ${message}`);
  process.exit(2);
}

async function makeFixture(dir: string): Promise<string> {
  const ffmpeg = resolveTool("ffmpeg", { startDir: PROJECT_ROOT });
  const file = path.join(dir, "fixture.mp4");
  await runFfmpeg({
    command: ffmpeg.path,
    args: [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=0x1a1a1a:s=640x360:r=30:d=${FIXTURE_SECONDS}`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:sample_rate=48000:duration=${FIXTURE_SECONDS}`,
      "-shortest",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-ac",
      "2",
      file,
    ],
    timeoutMs: 120_000,
    expectedDurationSec: FIXTURE_SECONDS,
  });
  return file;
}

async function main(): Promise<void> {
  const disk = preflightDisk({
    stage: "render",
    freeBytes: measureFreeBytes(PROJECT_ROOT).bytes,
  });
  if (!disk.ok) refuse(`disk gate refused: ${disk.message}`);

  const font = tryResolveCaptionFont({ projectRoot: PROJECT_ROOT });
  if (!font.ok) {
    refuse(
      `${font.error.message}\n` +
        "Set both CAPTION_FONT_FALLBACK_FAMILY and CAPTION_FONT_FALLBACK_DIR to " +
        "burn an explicit substitute face for this local simulation.",
    );
  }

  const dir = mkdtempSync(path.join(tmpdir(), "clipper-simulation-"));
  try {
    const sourcePath = await makeFixture(dir);

    const report = await runOperatorSimulation(
      {
        render: (input) => renderClip(input, { projectRoot: PROJECT_ROOT }),
        async upload(input) {
          // Local fake: nothing is written to B2.
          return {
            key: input.key,
            bytes: 1,
            sha256: "simulation",
            artifactId: "simulation-artifact",
            // No B2 write happened, so there is nothing to clean up here.
            cleanup: { dir, removed: false, reason: "absent" },
          };
        },
        async presignSource() {
          // The local encoder reads a file, not a URL.
          return sourcePath;
        },
        async presignClip(key) {
          return `https://signed.example.invalid/${encodeURIComponent(key)}`;
        },
      },
      { now: Date.now() },
    );

    console.log(JSON.stringify(report, null, 2));
    console.log("");
    console.log(
      `simulate:operator: OK — ${report.draft.written} candidate(s), ` +
        `${report.render.width}x${report.render.height} ` +
        `${report.render.durationSec.toFixed(1)} s clip, ` +
        `captions in "${report.render.captionFont?.family ?? "none"}"` +
        (report.render.captionFont?.fallback === true
          ? " (explicit fallback, not Anton)"
          : ""),
    );
    console.log(
      "simulate:operator: resilience — " +
        Object.entries(report.resilience)
          .map(([name, passed]) => `${name}=${passed ? "ok" : "FAIL"}`)
          .join(", "),
    );
    if (report.playback.keyLeaked) {
      console.error("simulate:operator: the private object key leaked into a URL");
      process.exit(1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(
    `simulate:operator: FAILED — ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
