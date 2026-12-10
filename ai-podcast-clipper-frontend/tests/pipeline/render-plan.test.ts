import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_RENDER_SEC,
  RENDER_TARGET,
  RenderPlanError,
  escapeFilterValue,
  planFromRenderRequest,
  planRender,
} from "../../src/lib/pipeline/render-plan.ts";

const BASE = {
  sourcePath: "C:\\media\\segment one.mp4",
  outputPath: "C:\\work\\clip.mp4",
  startSec: 12,
  endSec: 40,
};

test("the plan is 1080x1920 H.264 High in yuv420p with 128 kbps AAC and faststart", () => {
  const plan = planRender(BASE);

  assert.equal(plan.width, 1080);
  assert.equal(plan.height, 1920);
  assert.equal(plan.durationSec, 28);

  const args = plan.args.join(" ");
  assert.match(args, /-c:v libx264/);
  assert.match(args, /-profile:v high/);
  assert.match(args, /-pix_fmt yuv420p/);
  assert.match(args, /-c:a aac/);
  assert.match(args, /-b:a 128k/);
  assert.match(args, /-movflags \+faststart/);
  assert.ok(plan.args.includes(RENDER_TARGET.level));
});

test("the interval is applied before the input and the length pinned with -t", () => {
  const plan = planRender(BASE);
  const args = plan.args;

  const ss = args.indexOf("-ss");
  const input = args.indexOf("-i");
  const t = args.indexOf("-t");

  assert.ok(ss !== -1 && input !== -1 && t !== -1);
  assert.ok(ss < input, "-ss must come before -i for fast, accurate seeking");
  assert.equal(args[ss + 1], "12.000");
  assert.equal(args[t + 1], "28.000");
  assert.equal(args[input + 1], BASE.sourcePath, "the path is one argv entry");
});

test("only the first video and audio streams are mapped, and subtitles/data are dropped", () => {
  const args = planRender(BASE).args;
  assert.deepEqual(
    args.filter((arg) => arg === "0:v:0"),
    ["0:v:0"],
  );
  assert.ok(args.includes("0:a:0"));
  assert.ok(args.includes("-sn"));
  assert.ok(args.includes("-dn"));
});

test("the crop policy is scale-to-cover then centre-crop, with no letterboxing", () => {
  const args = planRender(BASE).args;
  const filter = args[args.indexOf("-vf") + 1] ?? "";

  assert.match(filter, /scale=1080:1920:force_original_aspect_ratio=increase/);
  assert.match(filter, /crop=1080:1920/);
  assert.doesNotMatch(filter, /pad=/);
});

test("a 45 s clip is accepted; anything longer is refused", () => {
  const atLimit = planRender({ ...BASE, startSec: 0, endSec: MAX_RENDER_SEC });
  assert.equal(atLimit.durationSec, 45);

  assert.throws(
    () => planRender({ ...BASE, startSec: 0, endSec: 45.001 }),
    (error: unknown) =>
      error instanceof RenderPlanError && /refuses anything over 45 s/.test(error.message),
  );
});

test("an inverted or empty interval is refused", () => {
  assert.throws(() => planRender({ ...BASE, startSec: 10, endSec: 10 }), RenderPlanError);
  assert.throws(() => planRender({ ...BASE, startSec: 10, endSec: 9 }), RenderPlanError);
  assert.throws(() => planRender({ ...BASE, startSec: -1 }), RenderPlanError);
  assert.throws(() => planRender({ ...BASE, startSec: Number.NaN }), RenderPlanError);
});

test("odd dimensions are refused because yuv420p cannot encode them", () => {
  assert.throws(
    () => planRender({ ...BASE, width: 1081 }),
    (error: unknown) => error instanceof RenderPlanError && /must be even/.test(error.message),
  );
  assert.throws(() => planRender({ ...BASE, height: -2 }), RenderPlanError);
});

test("a captions file and its font directory are escaped and quoted", () => {
  const plan = planRender({
    ...BASE,
    captionsPath: "C:\\Users\\Sam\\My Work\\captions.ass",
    fontsDir: "C:\\Users\\Sam\\My Work\\fonts",
  });
  const filter = plan.args[plan.args.indexOf("-vf") + 1] ?? "";

  // The drive colon is escaped *and* the value is quoted. Each alone was
  // verified against the pinned FFmpeg build to fail with "Invalid argument".
  assert.match(
    filter,
    /subtitles=filename='C\\:\/Users\/Sam\/My Work\/captions\.ass'/,
  );
  assert.match(filter, /fontsdir='C\\:\/Users\/Sam\/My Work\/fonts'/);
});

test("escapeFilterValue escapes the drive colon before quoting", () => {
  assert.equal(escapeFilterValue("C:\\a\\b.ass"), "'C\\:/a/b.ass'");
});

test("escapeFilterValue escapes every character the filtergraph reserves", () => {
  assert.equal(
    escapeFilterValue("/tmp/a,b;c[d].ass"),
    "'/tmp/a\\,b\\;c\\[d\\].ass'",
  );
});

test("escapeFilterValue refuses an apostrophe the filtergraph cannot express", () => {
  assert.throws(
    () => escapeFilterValue("/tmp/it's.ass"),
    (error: unknown) => error instanceof RenderPlanError && /apostrophe/.test(error.message),
  );
});

test("a caption plan escapes and quotes both filter values", () => {
  const plan = planRender({
    ...BASE,
    captionsPath: "C:\\work\\captions.ass",
    fontsDir: "C:\\work\\fonts",
  });
  const filter = plan.args[plan.args.indexOf("-vf") + 1] ?? "";
  assert.match(
    filter,
    /subtitles=filename='C\\:\/work\/captions\.ass':fontsdir='C\\:\/work\/fonts'/,
  );
});

test("shell metacharacters survive untouched in their own argv entry", () => {
  const sourcePath = "C:\\media\\a & b ^ c (1).mp4";
  const plan = planRender({ ...BASE, sourcePath });
  assert.equal(plan.args[plan.args.indexOf("-i") + 1], sourcePath);
});

test("a request whose width or height is not a multiple of two is refused before spawn", () => {
  const request = {
    sourceId: "s1",
    candidateId: "c1",
    startSec: 0,
    endSec: 30,
    width: 1079,
    height: 1920,
    captions: [],
  };
  assert.throws(
    () =>
      planFromRenderRequest(request, {
        sourcePath: "a.mp4",
        outputPath: "b.mp4",
      }),
    RenderPlanError,
  );
});

test("float intervals do not leak binary noise into -t", () => {
  const plan = planRender({ ...BASE, startSec: 0.1, endSec: 30.3 });
  assert.equal(plan.args[plan.args.indexOf("-t") + 1], "30.200");
});
