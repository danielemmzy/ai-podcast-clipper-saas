/**
 * Project-owned temporary directories.
 *
 * Everything here is restricted to `<project>/.tmp/`. The rules are deliberate:
 *
 *   - A render id is a strict identifier, never a path fragment, so `..` and
 *     absolute paths cannot escape.
 *   - Every path is re-validated against the temp root after resolution.
 *   - Directories are only removed when they carry the ownership marker this
 *     module writes. Age alone is never enough.
 *   - Symlinks are skipped, never followed, so a link cannot redirect a delete
 *     outside the project.
 *   - Cleanup is idempotent: a second call reports "absent" instead of failing.
 *
 * This module never scans or deletes anything else in the project.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export const TEMP_DIR_NAME = ".tmp";
export const RENDER_DIR_NAME = "render";
export const OWNER_MARKER = ".clipper-temp";
export const FAILURE_FILE = "FAILED.txt";

/** 24 hours: long enough to inspect a failure, short enough not to accumulate. */
export const DEFAULT_SWEEP_AGE_MS = 24 * 60 * 60 * 1000;

const RENDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const INSTALL_STAGING_PATTERN = /^ffmpeg-install-\d+$/;

export class TempPathError extends Error {
  candidate: string;
  root: string;

  constructor(message: string, candidate: string, root: string) {
    super(message);
    this.name = "TempPathError";
    this.candidate = candidate;
    this.root = root;
  }
}

export class TempCleanupError extends Error {
  candidate: string;
  cause: unknown;

  constructor(message: string, candidate: string, cause: unknown) {
    super(message);
    this.name = "TempCleanupError";
    this.candidate = candidate;
    this.cause = cause;
  }
}

export function resolveTempRoot(projectRoot: string): string {
  return path.resolve(projectRoot, TEMP_DIR_NAME);
}

/** The relative path if `candidate` is strictly inside `root`, else null. */
function relativeInside(root: string, candidate: string): string | null {
  const relative = path.relative(root, candidate);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return null;
  }
  return relative;
}

/** Throws unless `candidate` resolves strictly inside the project temp root. */
export function assertInsideTempRoot(
  projectRoot: string,
  candidate: string,
): string {
  const root = resolveTempRoot(projectRoot);
  const resolved = path.resolve(candidate);
  if (relativeInside(root, resolved) === null) {
    throw new TempPathError(
      `refusing a path outside the project temp root: ${resolved} (root ${root})`,
      resolved,
      root,
    );
  }
  return resolved;
}

export function assertRenderId(renderId: string): string {
  if (typeof renderId !== "string" || !RENDER_ID_PATTERN.test(renderId)) {
    throw new TempPathError(
      `invalid render id ${JSON.stringify(renderId)}; expected 1-64 chars of [A-Za-z0-9_-] starting alphanumeric`,
      String(renderId),
      "",
    );
  }
  return renderId;
}

/** Claim a directory as ours. Content is informational only. */
export function markOwned(dir: string, kind: string): void {
  writeFileSync(
    path.join(dir, OWNER_MARKER),
    `${kind}\nwritten by ai-podcast-clipper; safe to delete when stale\n`,
    "utf8",
  );
}

export function isOwned(dir: string): boolean {
  return existsSync(path.join(dir, OWNER_MARKER));
}

export function resolveRenderDir(projectRoot: string, renderId: string): string {
  assertRenderId(renderId);
  const dir = path.join(
    resolveTempRoot(projectRoot),
    RENDER_DIR_NAME,
    renderId,
  );
  return assertInsideTempRoot(projectRoot, dir);
}

/** Create (or reuse) `.tmp/render/<renderId>/` and mark it as project-owned. */
export function createRenderDir(projectRoot: string, renderId: string): string {
  const dir = resolveRenderDir(projectRoot, renderId);
  mkdirSync(dir, { recursive: true });
  if (!isOwned(dir)) markOwned(dir, "render");
  return dir;
}

export type CleanupReason =
  | "removed"
  | "absent"
  | "upload-not-verified"
  | "symlink"
  | "not-a-directory"
  | "no-ownership-marker";

export interface CleanupResult {
  dir: string;
  removed: boolean;
  reason: CleanupReason;
}

/**
 * Remove one render directory. Callers must only pass `uploadVerified: true`
 * after the artifact's size and ETag have been checked; an unverified upload
 * keeps its directory for inspection instead of silently losing evidence.
 */
export function cleanupRenderDir(
  projectRoot: string,
  renderId: string,
  options: { uploadVerified: boolean },
): CleanupResult {
  const dir = resolveRenderDir(projectRoot, renderId);

  if (!options.uploadVerified) {
    return { dir, removed: false, reason: "upload-not-verified" };
  }
  if (!existsSync(dir)) {
    return { dir, removed: false, reason: "absent" };
  }

  const stats = lstatSync(dir);
  if (stats.isSymbolicLink()) return { dir, removed: false, reason: "symlink" };
  if (!stats.isDirectory()) {
    return { dir, removed: false, reason: "not-a-directory" };
  }
  if (!isOwned(dir)) {
    return { dir, removed: false, reason: "no-ownership-marker" };
  }

  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    throw new TempCleanupError(`failed to remove ${dir}`, dir, error);
  }
  return { dir, removed: true, reason: "removed" };
}

/**
 * Keep a failed render's directory and leave a human-readable note. Nothing is
 * deleted: a failure is evidence until someone looks at it.
 */
export function recordRenderFailure(
  projectRoot: string,
  renderId: string,
  reason: string,
): string {
  const dir = createRenderDir(projectRoot, renderId);
  const file = path.join(dir, FAILURE_FILE);
  writeFileSync(file, `${new Date().toISOString()}\n${reason}\n`, "utf8");
  return file;
}

export interface SweepResult {
  root: string;
  removed: string[];
  kept: string[];
  skipped: Array<{ path: string; reason: string }>;
}

/**
 * Remove stale project-owned directories under `.tmp/`.
 *
 * Only two shapes are considered: direct children of `.tmp/render/`, and
 * `.tmp/ffmpeg-install-<pid>` staging. Both must carry the ownership marker.
 * Files at the temp root, unmarked directories, and symlinks are reported and
 * left alone.
 */
export function sweepTempRoot(input: {
  projectRoot: string;
  maxAgeMs?: number;
  now?: number;
}): SweepResult {
  const root = resolveTempRoot(input.projectRoot);
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_SWEEP_AGE_MS;
  const now = input.now ?? Date.now();

  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new RangeError(`maxAgeMs must be a finite number >= 0, got ${maxAgeMs}`);
  }
  if (!Number.isFinite(now) || now < 0) {
    throw new RangeError(`now must be a finite timestamp, got ${now}`);
  }

  const result: SweepResult = { root, removed: [], kept: [], skipped: [] };

  if (!existsSync(root)) return result;

  const rootStats = lstatSync(root);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    result.skipped.push({ path: root, reason: "temp-root-is-not-a-real-directory" });
    return result;
  }

  const candidates: string[] = [];

  const renderRoot = path.join(root, RENDER_DIR_NAME);
  if (existsSync(renderRoot)) {
    const renderStats = lstatSync(renderRoot);
    if (renderStats.isSymbolicLink() || !renderStats.isDirectory()) {
      result.skipped.push({
        path: renderRoot,
        reason: "render-root-is-not-a-real-directory",
      });
    } else {
      for (const entry of readdirSync(renderRoot, { withFileTypes: true })) {
        candidates.push(path.join(renderRoot, entry.name));
      }
    }
  }

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (INSTALL_STAGING_PATTERN.test(entry.name)) {
      candidates.push(path.join(root, entry.name));
    }
  }

  for (const candidate of candidates) {
    let resolved: string;
    try {
      resolved = assertInsideTempRoot(input.projectRoot, candidate);
    } catch {
      result.skipped.push({ path: candidate, reason: "outside-temp-root" });
      continue;
    }

    const stats = lstatSync(resolved);
    if (stats.isSymbolicLink()) {
      result.skipped.push({ path: resolved, reason: "symlink" });
      continue;
    }
    if (!stats.isDirectory()) {
      result.skipped.push({ path: resolved, reason: "not-a-directory" });
      continue;
    }
    if (!isOwned(resolved)) {
      result.skipped.push({ path: resolved, reason: "no-ownership-marker" });
      continue;
    }
    if (now - stats.mtimeMs < maxAgeMs) {
      result.kept.push(resolved);
      continue;
    }

    try {
      rmSync(resolved, { recursive: true, force: true });
      result.removed.push(resolved);
    } catch (error) {
      throw new TempCleanupError(`failed to remove ${resolved}`, resolved, error);
    }
  }

  return result;
}
