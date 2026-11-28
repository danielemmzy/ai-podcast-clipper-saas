import test from "node:test";
import assert from "node:assert/strict";

import { DISK_BUDGET } from "../../src/lib/pipeline/disk.ts";
import { evaluateRenderPreflight } from "../../src/lib/pipeline/render-preflight.ts";
import type {
  RenderEnvironment,
  RenderSourceShape,
} from "../../src/lib/pipeline/render-preflight.ts";

const ROOMY = 4 * 1024 * 1024 * 1024;

const HEALTHY: RenderEnvironment = {
  font: { ok: true },
  ffmpeg: { ok: true },
  ffprobe: { ok: true },
  freeBytes: ROOMY,
};

const UPLOAD: RenderSourceShape = {
  kind: "UPLOAD",
  storageMode: "PERSISTED_UPLOAD",
  originalKey: "sources/source-1/original",
};

function run(
  environment: RenderEnvironment,
  source: RenderSourceShape | undefined,
  phase: "enqueue" | "drain" = "enqueue",
) {
  return evaluateRenderPreflight({
    environment,
    ...(source === undefined ? {} : { source }),
    phase,
  });
}

test("a healthy upload environment passes", () => {
  assert.deepEqual(run(HEALTHY, UPLOAD), { ok: true });
});

test("a URL source is refused with the O-05 explanation before anything else", () => {
  const result = run(
    { ...HEALTHY, font: { ok: false, message: "Anton is missing" } },
    { kind: "YOUTUBE", storageMode: "EPHEMERAL_URL", originalKey: null },
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SOURCE_UNSUPPORTED");
  assert.match(result.message, /O-05/);
  assert.match(result.message, /approval was not consumed/);
});

test("a missing source original is a refusal, not an empty render", () => {
  const result = run(HEALTHY, { ...UPLOAD, originalKey: null });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SOURCE_ORIGINAL_MISSING");
});

test("a missing font names O-03 and keeps the approval", () => {
  const result = run(
    {
      ...HEALTHY,
      font: { ok: false, message: "Caption font Anton is missing" },
    },
    UPLOAD,
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "FONT_MISSING");
  assert.match(result.message, /Anton/);
  assert.match(result.message, /approval was not consumed/);
});

test("a missing ffmpeg or ffprobe is reported separately", () => {
  const noFfmpeg = run(
    { ...HEALTHY, ffmpeg: { ok: false, message: "ffmpeg not found" } },
    UPLOAD,
  );
  assert.equal(noFfmpeg.ok, false);
  if (!noFfmpeg.ok) assert.equal(noFfmpeg.code, "FFMPEG_MISSING");

  const noFfprobe = run(
    { ...HEALTHY, ffprobe: { ok: false, message: "ffprobe not found" } },
    UPLOAD,
  );
  assert.equal(noFfprobe.ok, false);
  if (!noFfprobe.ok) assert.equal(noFfprobe.code, "FFPROBE_MISSING");
});

test("an unmeasurable disk is a refusal with the measurement error", () => {
  const result = run(
    { ...HEALTHY, freeBytes: null, diskError: "powershell could not start" },
    UPLOAD,
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "DISK_UNMEASURABLE");
  assert.match(result.message, /powershell/);
});

test("a short disk reports the exact shortfall", () => {
  const result = run(
    { ...HEALTHY, freeBytes: DISK_BUDGET.renderWorkingSet },
    UPLOAD,
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "DISK_SHORT");
  assert.match(result.message, /Free .* or point the media directory/);
});

test("a drain says no job was claimed rather than no approval was consumed", () => {
  const result = run(
    { ...HEALTHY, font: { ok: false, message: "Anton is missing" } },
    undefined,
    "drain",
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.message, /No job was claimed/);
});
