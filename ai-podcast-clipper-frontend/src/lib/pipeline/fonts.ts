/**
 * Caption font resolution.
 *
 * The requirement is not "use a bold font", it is "use Anton, or fail". A
 * silent fallback to a system face changes the look of every clip and hides a
 * broken install, so this module never substitutes: if Anton is missing, the
 * caller gets an error naming the file, the directory and the licence.
 *
 * The font itself is part of O-03 in `TICKETS.md` — one ~150 KB OFL file.
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

export const CAPTION_FONT_FAMILY = "Anton";
export const CAPTION_FONT_FILES = [
  "Anton-Regular.ttf",
  "Anton-Regular.otf",
] as const;

/** Where the operator can drop the file without touching configuration. */
export const FONT_SEARCH_DIRS = ["assets/fonts", "tools/fonts"] as const;

export class FontMissingError extends Error {
  readonly searchedDirs: string[];
  readonly expectedFiles: readonly string[];

  constructor(searchedDirs: string[], detail?: string) {
    const files = CAPTION_FONT_FILES.join(" or ");
    super(
      `Caption font "${CAPTION_FONT_FAMILY}" is missing: expected ${files} in ` +
        `${searchedDirs.join(" | ") || "(no directory searched)"}. ` +
        `Download it from the google/fonts OFL directory (see TICKETS.md O-03) — ` +
        `the renderer refuses to substitute another face.` +
        (detail === undefined ? "" : ` ${detail}`),
    );
    this.name = "FontMissingError";
    this.searchedDirs = searchedDirs;
    this.expectedFiles = CAPTION_FONT_FILES;
  }
}

export interface ResolvedFont {
  family: string;
  /** Absolute path to the font file. */
  path: string;
  /** Directory passed to FFmpeg's `subtitles` filter. */
  dir: string;
}

export interface ResolveFontOptions {
  env?: Record<string, string | undefined>;
  projectRoot?: string;
}

/**
 * Case-insensitive lookup. Windows would match anyway; being explicit keeps
 * behaviour identical when the same code runs on a case-sensitive filesystem.
 */
function findFontIn(dir: string): string | null {
  if (!existsSync(dir)) return null;

  const wanted = new Set(CAPTION_FONT_FILES.map((name) => name.toLowerCase()));
  for (const entry of readdirSync(dir)) {
    if (wanted.has(entry.toLowerCase())) return path.join(dir, entry);
  }
  return null;
}

export function resolveCaptionFont(
  options: ResolveFontOptions = {},
): ResolvedFont {
  const env = options.env ?? process.env;
  const projectRoot = options.projectRoot ?? process.cwd();
  const searched: string[] = [];

  const override = env.CAPTION_FONT_DIR;
  if (override !== undefined && override.trim() !== "") {
    const dir = path.resolve(override);
    const found = findFontIn(dir);
    if (found === null) {
      // An explicit setting that does not contain the font is a configuration
      // error, not a reason to look elsewhere.
      throw new FontMissingError(
        [dir],
        "CAPTION_FONT_DIR is set but contains no matching file.",
      );
    }
    return { family: CAPTION_FONT_FAMILY, path: found, dir };
  }

  for (const relative of FONT_SEARCH_DIRS) {
    const dir = path.join(projectRoot, relative);
    searched.push(dir);
    const found = findFontIn(dir);
    if (found !== null) {
      return { family: CAPTION_FONT_FAMILY, path: found, dir };
    }
  }

  throw new FontMissingError(searched);
}

/** Non-throwing form for health checks and preflight messages. */
export function tryResolveCaptionFont(
  options: ResolveFontOptions = {},
): { ok: true; font: ResolvedFont } | { ok: false; error: FontMissingError } {
  try {
    return { ok: true, font: resolveCaptionFont(options) };
  } catch (error) {
    if (error instanceof FontMissingError) return { ok: false, error };
    throw error;
  }
}
