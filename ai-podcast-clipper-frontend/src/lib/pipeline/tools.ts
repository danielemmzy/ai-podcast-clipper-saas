/**
 * Locate the media binaries.
 *
 * Order: `FFMPEG_PATH` / `FFPROBE_PATH` override, then the project-local
 * `tools/ffmpeg/` pair installed by T-001, then `PATH`.
 *
 * This module never downloads and never installs. A missing tool is a typed
 * error that says where it looked and which ticket provides it, so a failure
 * at preflight cannot be mistaken for a mid-render spawn error.
 */

import { existsSync } from "node:fs";
import path from "node:path";

export type ToolName = "ffmpeg" | "ffprobe";
export type ToolSource = "env" | "project" | "path";

const ENV_VAR: Record<ToolName, string> = {
  ffmpeg: "FFMPEG_PATH",
  ffprobe: "FFPROBE_PATH",
};

/** The ticket that installs the portable pair. */
const PROVIDED_BY = "T-001";

export class ToolMissingError extends Error {
  tool: ToolName;
  searched: string[];
  ticket: string;

  constructor(tool: ToolName, searched: string[], detail?: string) {
    const shown = searched.slice(0, 6);
    if (searched.length > shown.length) {
      shown.push(`…and ${searched.length - shown.length} more`);
    }
    super(
      `${tool} not found. Looked in: ${shown.length > 0 ? shown.join(", ") : "(nothing)"}.` +
        `${detail ? ` ${detail}` : ""} Install the portable pair (${PROVIDED_BY}) ` +
        `or set ${ENV_VAR[tool]}.`,
    );
    this.name = "ToolMissingError";
    this.tool = tool;
    this.searched = searched;
    this.ticket = PROVIDED_BY;
  }
}

export interface ResolvedTool {
  name: ToolName;
  path: string;
  source: ToolSource;
}

export function executableName(
  name: ToolName,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? `${name}.exe` : name;
}

/** Walk up from `startDir` looking for a `tools/ffmpeg` directory. */
export function findProjectToolsDir(
  startDir: string = process.cwd(),
  maxLevels = 5,
): string | null {
  let dir = path.resolve(startDir);
  for (let level = 0; level < maxLevels; level += 1) {
    const candidate = path.join(dir, "tools", "ffmpeg");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

export interface ResolveToolOptions {
  /**
   * Environment map. Deliberately not `NodeJS.ProcessEnv`: Next augments that
   * type with required keys, which makes partial maps in tests unassignable.
   */
  env?: Record<string, string | undefined>;
  startDir?: string;
  platform?: NodeJS.Platform;
}

export function resolveTool(
  name: ToolName,
  options: ResolveToolOptions = {},
): ResolvedTool {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const file = executableName(name, platform);
  const searched: string[] = [];

  const override = env[ENV_VAR[name]];
  if (override !== undefined && override.trim() !== "") {
    searched.push(`${ENV_VAR[name]}=${override}`);
    if (!existsSync(override)) {
      throw new ToolMissingError(
        name,
        searched,
        `${ENV_VAR[name]} is set but the file does not exist.`,
      );
    }
    return { name, path: override, source: "env" };
  }

  const toolsDir = findProjectToolsDir(options.startDir);
  if (toolsDir !== null) {
    const candidate = path.join(toolsDir, file);
    searched.push(candidate);
    if (existsSync(candidate)) return { name, path: candidate, source: "project" };
  }

  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, file);
    searched.push(candidate);
    if (existsSync(candidate)) return { name, path: candidate, source: "path" };
  }

  throw new ToolMissingError(name, searched);
}
