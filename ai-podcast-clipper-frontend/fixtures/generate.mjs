/**
 * Optional: generate local media fixtures with ffmpeg.
 *
 * NOT RUN during Phase 0. ffmpeg is not installed yet, and installing it is a
 * separate decision. When it is available:
 *
 *   node fixtures/generate.mjs
 *
 * Produces a ~4 MB 90 s 640x360 file, which is enough to exercise trimming,
 * scene detection and the render path without touching the network.
 */

import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, "media");
const outFile = path.join(outDir, "fixture-90s.mp4");

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.on("error", (error) => {
      if (error.code === "ENOENT") {
        reject(
          new Error(
            `${command} is not on PATH. Install it first; see IMPLEMENTATION_PLAN.md section 13.`,
          ),
        );
        return;
      }
      reject(error);
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with ${code}`));
    });
  });
}

await mkdir(outDir, { recursive: true });

await run("ffmpeg", [
  "-y",
  "-f",
  "lavfi",
  "-i",
  "testsrc2=size=640x360:rate=30:duration=90",
  "-f",
  "lavfi",
  "-i",
  "sine=frequency=440:duration=90",
  "-c:v",
  "libx264",
  "-preset",
  "veryfast",
  "-crf",
  "32",
  "-c:a",
  "aac",
  "-b:a",
  "64k",
  "-shortest",
  outFile,
]);

console.log(`wrote ${outFile}`);
