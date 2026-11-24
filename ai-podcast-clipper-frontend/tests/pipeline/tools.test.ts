import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  executableName,
  findProjectToolsDir,
  resolveTool,
  ToolMissingError,
} from "../../src/lib/pipeline/tools.ts";

function scratch(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "tool-resolver-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function place(root: string, ...segments: string[]): string {
  const file = path.join(root, ...segments);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "", "utf8");
  return file;
}

test("an env override wins and is labelled", (t) => {
  const dir = scratch(t);
  const fake = place(dir, "custom", "ffmpeg.exe");

  const resolved = resolveTool("ffmpeg", {
    env: { FFMPEG_PATH: fake },
    startDir: dir,
  });

  assert.equal(resolved.source, "env");
  assert.equal(resolved.path, fake);
});

test("a project tools/ffmpeg directory is found by walking up", (t) => {
  const root = scratch(t);
  const expected = place(root, "tools", "ffmpeg", "ffmpeg.exe");
  const nested = path.join(root, "a", "b", "c");
  mkdirSync(nested, { recursive: true });

  assert.equal(
    findProjectToolsDir(nested),
    path.join(root, "tools", "ffmpeg"),
  );

  const resolved = resolveTool("ffmpeg", { env: {}, startDir: nested });
  assert.equal(resolved.source, "project");
  assert.equal(resolved.path, expected);
});

test("PATH is the last resort", (t) => {
  const bin = scratch(t);
  const fake = place(bin, "ffmpeg.exe");
  const startDir = scratch(t);

  const resolved = resolveTool("ffmpeg", {
    env: { PATH: bin },
    startDir,
  });

  assert.equal(resolved.source, "path");
  assert.equal(resolved.path, fake);
});

test("a missing tool is a typed error that names the ticket", (t) => {
  const startDir = scratch(t);

  assert.throws(
    () => resolveTool("ffprobe", { env: {}, startDir }),
    (error: unknown) => {
      assert.ok(error instanceof ToolMissingError);
      assert.equal(error.tool, "ffprobe");
      assert.equal(error.ticket, "T-001");
      assert.match(error.message, /FFPROBE_PATH/);
      return true;
    },
  );
});

test("a broken env override fails loudly instead of silently falling back", (t) => {
  const root = scratch(t);
  place(root, "tools", "ffmpeg", "ffmpeg.exe");

  assert.throws(
    () =>
      resolveTool("ffmpeg", {
        env: { FFMPEG_PATH: path.join(root, "does-not-exist.exe") },
        startDir: root,
      }),
    (error: unknown) => {
      assert.ok(error instanceof ToolMissingError);
      assert.match(error.message, /does not exist/);
      return true;
    },
  );
});

test("executable names follow the platform", () => {
  assert.equal(executableName("ffmpeg", "win32"), "ffmpeg.exe");
  assert.equal(executableName("ffprobe", "linux"), "ffprobe");
});
