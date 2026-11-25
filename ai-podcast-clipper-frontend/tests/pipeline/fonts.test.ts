import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  CAPTION_FONT_FAMILY,
  FontMissingError,
  resolveCaptionFont,
  tryResolveCaptionFont,
} from "../../src/lib/pipeline/fonts.ts";

function project(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "clipper-fonts-"));
  return dir;
}

test("a missing Anton font is an error that names the file and the directory", (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.throws(
    () => resolveCaptionFont({ projectRoot: root, env: {} }),
    (error: unknown) => {
      assert.ok(error instanceof FontMissingError);
      assert.equal(error.name, "FontMissingError");
      assert.match(error.message, /Anton-Regular\.ttf/);
      assert.match(error.message, /assets[\\/]fonts/);
      assert.match(error.message, /refuses to substitute/);
      assert.equal(error.expectedFiles.length, 2);
      return true;
    },
  );
});

test("the font is found in assets/fonts without any configuration", (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "assets", "fonts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "Anton-Regular.ttf"), "not a real font");

  const font = resolveCaptionFont({ projectRoot: root, env: {} });
  assert.equal(font.family, CAPTION_FONT_FAMILY);
  assert.equal(font.dir, dir);
  assert.equal(path.basename(font.path), "Anton-Regular.ttf");
});

test("lookup is case-insensitive so a differently-cased download still works", (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "tools", "fonts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "anton-regular.OTF"), "not a real font");

  const font = resolveCaptionFont({ projectRoot: root, env: {} });
  assert.equal(font.dir, dir);
  assert.equal(path.basename(font.path), "anton-regular.OTF");
});

test("CAPTION_FONT_DIR pointing at an empty directory is an error, not a fallback", (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // A font exists in the default location, but the explicit setting must win.
  const defaultDir = path.join(root, "assets", "fonts");
  mkdirSync(defaultDir, { recursive: true });
  writeFileSync(path.join(defaultDir, "Anton-Regular.ttf"), "not a real font");

  const empty = path.join(root, "somewhere-else");
  mkdirSync(empty);

  assert.throws(
    () => resolveCaptionFont({ projectRoot: root, env: { CAPTION_FONT_DIR: empty } }),
    (error: unknown) =>
      error instanceof FontMissingError &&
      error.searchedDirs.length === 1 &&
      error.searchedDirs[0] === empty &&
      /CAPTION_FONT_DIR is set/.test(error.message),
  );
});

test("CAPTION_FONT_DIR with the font resolves to that directory", (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "custom");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "Anton-Regular.ttf"), "not a real font");

  const font = resolveCaptionFont({ projectRoot: root, env: { CAPTION_FONT_DIR: dir } });
  assert.equal(font.dir, dir);
});

test("the non-throwing form returns the error instead of raising", (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const missing = tryResolveCaptionFont({ projectRoot: root, env: {} });
  assert.equal(missing.ok, false);
  assert.ok(missing.ok === false && missing.error instanceof FontMissingError);

  const dir = path.join(root, "assets", "fonts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "Anton-Regular.ttf"), "not a real font");

  const found = tryResolveCaptionFont({ projectRoot: root, env: {} });
  assert.equal(found.ok, true);
  assert.ok(found.ok && found.font.family === "Anton");
});
