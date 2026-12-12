/**
 * Caption font resolution.
 *
 * The requirement is not "use a bold font", it is "use Anton, or fail". A
 * *silent* fallback to a system face changes the look of every clip and hides a
 * broken install, so this module never substitutes on its own: if Anton is
 * missing, the caller gets an error naming the file, the directory and the
 * licence.
 *
 * The one sanctioned substitute is explicit and recorded. Setting both
 * `CAPTION_FONT_FALLBACK_FAMILY` and `CAPTION_FONT_FALLBACK_DIR` says "if Anton
 * is absent, burn this named face instead". The resolved font then reports
 * `fallback: true`, and the renderer records the family and file it actually
 * used, so a clip can never silently claim Anton while using something else.
 * Half a configuration is an error, not a fallback.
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

/** Opt-in, explicit substitute face; both must be set together. */
export const CAPTION_FONT_FALLBACK_DIR_ENV = "CAPTION_FONT_FALLBACK_DIR";
export const CAPTION_FONT_FALLBACK_FAMILY_ENV = "CAPTION_FONT_FALLBACK_FAMILY";

/** Known family -> file names, so a common system face needs no guessing. */
const FALLBACK_FILE_ALIASES: Record<string, readonly string[]> = {
  impact: ["impact.ttf"],
  arial: ["arial.ttf"],
  "arial bold": ["arialbd.ttf"],
  "segoe ui": ["segoeui.ttf"],
  "dejavu sans": ["DejaVuSans.ttf", "DejaVuSans-Bold.ttf"],
};

export class FontMissingError extends Error {
  readonly searchedDirs: string[];
  readonly expectedFiles: readonly string[];

  constructor(searchedDirs: string[], detail?: string) {
    const files = CAPTION_FONT_FILES.join(" or ");
    super(
      `Caption font "${CAPTION_FONT_FAMILY}" is missing: expected ${files} in ` +
        `${searchedDirs.join(" | ") || "(no directory searched)"}. ` +
                  `Download it from the google/fonts OFL directory (see TICKETS.md O-03) — ` +
        `the renderer refuses to substitute another face unless ` +
        `${CAPTION_FONT_FALLBACK_FAMILY_ENV} and ${CAPTION_FONT_FALLBACK_DIR_ENV} ` +
        `name one explicitly.` +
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
  /**
   * True when this is the configured substitute face rather than Anton. The
   * renderer records it so a clip never silently claims the intended face.
   */
  fallback: boolean;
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

/**
 * Find the explicit substitute face inside its configured directory.
 *
 * Known families map to their usual file name; anything else is matched by
 * case-insensitive stem (`MyFont` -> `myfont.ttf`). No directory is searched
 * implicitly, so a typo in the family is an error rather than a surprise face.
 */
function findFallbackIn(dir: string, family: string): string | null {
  if (!existsSync(dir)) return null;

  const normalised = family.trim().toLowerCase();
  const wanted = new Set(
    [
      ...(FALLBACK_FILE_ALIASES[normalised] ?? []),
      `${normalised}.ttf`,
      `${normalised}.otf`,
    ].map((name) => name.toLowerCase()),
  );

  const entries = readdirSync(dir);
  for (const entry of entries) {
    if (wanted.has(entry.toLowerCase())) return path.join(dir, entry);
  }

  // `Arial Bold` -> `arialbold.ttf` when the file is not one of the aliases.
  const squashed = normalised.replace(/[^a-z0-9]/g, "");
  for (const entry of entries) {
    const stem = entry
      .replace(/\.(ttf|otf)$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    if (stem === squashed) return path.join(dir, entry);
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
    return { family: CAPTION_FONT_FAMILY, path: found, dir, fallback: false };
  }

  for (const relative of FONT_SEARCH_DIRS) {
    const dir = path.join(projectRoot, relative);
    searched.push(dir);
    const found = findFontIn(dir);
    if (found !== null) {
      return { family: CAPTION_FONT_FAMILY, path: found, dir, fallback: false };
    }
  }

  // The sanctioned substitute: explicit, and reported as a fallback.
  const fallbackDir = env[CAPTION_FONT_FALLBACK_DIR_ENV]?.trim() ?? "";
  const fallbackFamily = env[CAPTION_FONT_FALLBACK_FAMILY_ENV]?.trim() ?? "";
  if (fallbackDir !== "" || fallbackFamily !== "") {
    if (fallbackDir === "" || fallbackFamily === "") {
      throw new FontMissingError(
        searched,
        `A fallback needs both ${CAPTION_FONT_FALLBACK_FAMILY_ENV} and ` +
          `${CAPTION_FONT_FALLBACK_DIR_ENV}; only one is set, so no face is ` +
          "chosen.",
      );
    }
    const dir = path.resolve(fallbackDir);
    const found = findFallbackIn(dir, fallbackFamily);
    if (found === null) {
      throw new FontMissingError(
        [dir],
        `The configured fallback face "${fallbackFamily}" has no matching ` +
          `file in ${dir}. Nothing was substituted.`,
      );
    }
    return { family: fallbackFamily, path: found, dir, fallback: true };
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
