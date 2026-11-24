import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  assertInsideTempRoot,
  cleanupRenderDir,
  createRenderDir,
  DEFAULT_SWEEP_AGE_MS,
  FAILURE_FILE,
  isOwned,
  markOwned,
  OWNER_MARKER,
  recordRenderFailure,
  resolveRenderDir,
  resolveTempRoot,
  sweepTempRoot,
  TempPathError,
} from "../../src/lib/pipeline/temp.ts";

function project(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "clipper-temp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ageDir(dir: string, ageMs: number): void {
  const past = new Date(Date.now() - ageMs);
  utimesSync(dir, past, past);
}

function makeJunction(target: string, link: string): boolean {
  try {
    symlinkSync(target, link, "junction");
    return true;
  } catch {
    return false;
  }
}

test("render ids cannot carry path fragments", (t) => {
  const root = project(t);

  for (const bad of [
    "",
    " ",
    "../evil",
    "..\\evil",
    "a/b",
    "a\\b",
    ".hidden",
    "with space",
    "x".repeat(65),
  ]) {
    assert.throws(
      () => resolveRenderDir(root, bad),
      TempPathError,
      `expected ${JSON.stringify(bad)} to be rejected`,
    );
  }

  assert.ok(resolveRenderDir(root, "render_01-abc").endsWith(path.join("render", "render_01-abc")));
});

test("a path must stay strictly inside the temp root", (t) => {
  const root = project(t);
  const tempRoot = resolveTempRoot(root);

  assert.equal(
    assertInsideTempRoot(root, path.join(tempRoot, "render", "one")),
    path.join(tempRoot, "render", "one"),
  );

  // The root itself is not a deletable target.
  assert.throws(() => assertInsideTempRoot(root, tempRoot), TempPathError);
  assert.throws(() => assertInsideTempRoot(root, path.join(root, "src")), TempPathError);
  assert.throws(
    () => assertInsideTempRoot(root, path.join(root, "..", "outside")),
    TempPathError,
  );
  assert.throws(() => assertInsideTempRoot(root, "C:\\Windows"), TempPathError);
});

test("creating a render directory is idempotent and marks ownership", (t) => {
  const root = project(t);

  const first = createRenderDir(root, "job1");
  const second = createRenderDir(root, "job1");

  assert.equal(first, second);
  assert.equal(isOwned(first), true);
  assert.match(readFileSync(path.join(first, OWNER_MARKER), "utf8"), /render/);
});

test("cleanup refuses until the upload is verified", (t) => {
  const root = project(t);
  const dir = createRenderDir(root, "job2");
  writeFileSync(path.join(dir, "clip.mp4"), "bytes", "utf8");

  const result = cleanupRenderDir(root, "job2", { uploadVerified: false });

  assert.equal(result.removed, false);
  assert.equal(result.reason, "upload-not-verified");
  assert.equal(existsSync(dir), true);
});

test("verified cleanup removes a partially completed job", (t) => {
  const root = project(t);
  const dir = createRenderDir(root, "job3");
  mkdirSync(path.join(dir, "nested", "deeper"), { recursive: true });
  writeFileSync(path.join(dir, "nested", "deeper", "clip.mp4"), "bytes", "utf8");
  writeFileSync(path.join(dir, "captions.ass"), "[Script Info]", "utf8");

  const first = cleanupRenderDir(root, "job3", { uploadVerified: true });
  const second = cleanupRenderDir(root, "job3", { uploadVerified: true });

  assert.equal(first.removed, true);
  assert.equal(first.reason, "removed");
  assert.equal(existsSync(dir), false);
  // Idempotent: the second call reports absence instead of throwing.
  assert.equal(second.removed, false);
  assert.equal(second.reason, "absent");
});

test("an unmarked directory is never deleted", (t) => {
  const root = project(t);
  const dir = path.join(resolveTempRoot(root), "render", "not-ours");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "keep.txt"), "user data", "utf8");

  const result = cleanupRenderDir(root, "not-ours", { uploadVerified: true });

  assert.equal(result.removed, false);
  assert.equal(result.reason, "no-ownership-marker");
  assert.equal(existsSync(path.join(dir, "keep.txt")), true);
});

test("a symlinked render directory is refused, and its target survives", (t) => {
  const root = project(t);
  const outside = project(t);
  writeFileSync(path.join(outside, "precious.txt"), "do not delete", "utf8");

  const link = path.join(resolveTempRoot(root), "render", "linked");
  mkdirSync(path.dirname(link), { recursive: true });
  if (!makeJunction(outside, link)) {
    t.skip("junction creation is not permitted on this host");
    return;
  }

  const result = cleanupRenderDir(root, "linked", { uploadVerified: true });

  assert.equal(result.removed, false);
  assert.equal(result.reason, "symlink");
  assert.equal(existsSync(path.join(outside, "precious.txt")), true);
});

test("a failed render keeps its evidence and records why", (t) => {
  const root = project(t);
  const dir = createRenderDir(root, "job4");

  const file = recordRenderFailure(root, "job4", "ffmpeg exited 1");

  assert.equal(file, path.join(dir, FAILURE_FILE));
  assert.match(readFileSync(file, "utf8"), /ffmpeg exited 1/);
  assert.equal(existsSync(dir), true);
});

test("the sweep removes stale owned directories and keeps fresh ones", (t) => {
  const root = project(t);
  const oldDir = createRenderDir(root, "old");
  const freshDir = createRenderDir(root, "fresh");
  ageDir(oldDir, 60_000);

  const result = sweepTempRoot({ projectRoot: root, maxAgeMs: 1_000 });

  assert.deepEqual(result.removed, [oldDir]);
  assert.deepEqual(result.kept, [freshDir]);
  assert.equal(existsSync(oldDir), false);
  assert.equal(existsSync(freshDir), true);
});

test("the sweep never deletes unrelated entries under the temp root", (t) => {
  const root = project(t);
  const tempRoot = resolveTempRoot(root);
  mkdirSync(tempRoot, { recursive: true });

  // A plain file and an unmarked directory are not ours to delete.
  writeFileSync(path.join(tempRoot, "notes.txt"), "user data", "utf8");
  const unmarked = path.join(tempRoot, "render", "unmarked");
  mkdirSync(unmarked, { recursive: true });
  writeFileSync(path.join(unmarked, "keep.txt"), "user data", "utf8");
  ageDir(unmarked, 60_000);

  const result = sweepTempRoot({ projectRoot: root, maxAgeMs: 0 });

  assert.equal(existsSync(path.join(tempRoot, "notes.txt")), true);
  assert.equal(existsSync(path.join(unmarked, "keep.txt")), true);
  assert.equal(result.removed.length, 0);
  assert.ok(
    result.skipped.some((entry) => entry.reason === "no-ownership-marker"),
  );
});

test("stale install staging is swept only when marked", (t) => {
  const root = project(t);
  const tempRoot = resolveTempRoot(root);
  const marked = path.join(tempRoot, "ffmpeg-install-1111");
  const unmarked = path.join(tempRoot, "ffmpeg-install-2222");
  mkdirSync(marked, { recursive: true });
  mkdirSync(unmarked, { recursive: true });
  markOwned(marked, "ffmpeg-install");
  ageDir(marked, 60_000);
  ageDir(unmarked, 60_000);

  const result = sweepTempRoot({ projectRoot: root, maxAgeMs: 1_000 });

  assert.deepEqual(result.removed, [marked]);
  assert.equal(existsSync(unmarked), true);
});

test("the sweep skips symlinked render entries", (t) => {
  const root = project(t);
  const outside = project(t);
  writeFileSync(path.join(outside, "precious.txt"), "do not delete", "utf8");

  const link = path.join(resolveTempRoot(root), "render", "linked");
  mkdirSync(path.dirname(link), { recursive: true });
  if (!makeJunction(outside, link)) {
    t.skip("junction creation is not permitted on this host");
    return;
  }

  const result = sweepTempRoot({ projectRoot: root, maxAgeMs: 0 });

  assert.equal(result.removed.length, 0);
  assert.ok(result.skipped.some((entry) => entry.reason === "symlink"));
  assert.equal(existsSync(path.join(outside, "precious.txt")), true);
});

test("sweeping an untouched project is a no-op", (t) => {
  const root = project(t);

  const result = sweepTempRoot({ projectRoot: root });

  assert.deepEqual(result.removed, []);
  assert.equal(result.root, resolveTempRoot(root));
});

test("the sweep rejects a nonsensical age instead of deleting everything", (t) => {
  const root = project(t);

  assert.throws(() => sweepTempRoot({ projectRoot: root, maxAgeMs: -1 }), RangeError);
  assert.throws(
    () => sweepTempRoot({ projectRoot: root, maxAgeMs: Number.NaN }),
    RangeError,
  );
});

test("the default sweep window is a day", () => {
  assert.equal(DEFAULT_SWEEP_AGE_MS, 24 * 60 * 60 * 1000);
});
