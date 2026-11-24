/**
 * Free-space measurement.
 *
 * `disk.ts` is pure: it decides, given a number. This module produces that
 * number and is the only place allowed to touch the filesystem or spawn a
 * process to find out how much room is left.
 *
 * Why this exists: Node's `statfsSync` reports `bfree`/`bavail` as 0 on
 * Windows even when the volume has plenty of space (verified on Windows 11 +
 * Node 24: `blocks` is correct, free counts are zero). Trusting it would make
 * every preflight refuse. On Windows the measurement therefore comes from
 * PowerShell's drive provider, invoked with an argv array and no shell.
 */

import { spawnSync } from "node:child_process";
import { statfsSync } from "node:fs";
import path from "node:path";

export class DiskMeasurementError extends Error {
  target: string;

  constructor(message: string, target: string) {
    super(message);
    this.name = "DiskMeasurementError";
    this.target = target;
  }
}

export type FreeSpaceSource = "statfs" | "powershell";

export interface FreeSpaceReading {
  bytes: number;
  source: FreeSpaceSource;
}

/**
 * Parse the single unsigned integer `Get-PSDrive` prints. Zero is a valid
 * reading (a genuinely full disk); it is the caller's preflight that refuses.
 */
export function parsePowerShellFreeBytes(output: string): number {
  const text = output.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(
      `expected a byte count, got ${JSON.stringify(output.slice(0, 80))}`,
    );
  }
  const bytes = Number(text);
  if (!Number.isSafeInteger(bytes)) {
    throw new Error(`byte count is not a safe integer: ${text}`);
  }
  return bytes;
}

/** "C:\Users\x" -> "C" for the PowerShell drive provider. */
export function driveNameFor(target: string): string {
  const root = path.parse(path.resolve(target)).root; // "C:\"
  const name = root.replace(/[\\/]+$/, "").replace(/:$/, ""); // "C"
  if (!/^[A-Za-z]$/.test(name)) {
    throw new DiskMeasurementError(
      `cannot map ${target} to a local drive letter (root ${JSON.stringify(root)})`,
      target,
    );
  }
  return name;
}

function measureWithPowerShell(target: string, drive: string): number {
  const result = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-PSDrive -Name '${drive}').Free`,
    ],
    { encoding: "utf8", windowsHide: true, shell: false, timeout: 30_000 },
  );

  if (result.error) {
    const spawnError = result.error as NodeJS.ErrnoException;
    throw new DiskMeasurementError(
      `powershell could not start: ${spawnError.code ?? result.error.message}`,
      target,
    );
  }
  if (result.status !== 0) {
    throw new DiskMeasurementError(
      `powershell exited ${result.status}: ${(result.stderr || "").trim().slice(0, 300)}`,
      target,
    );
  }
  return parsePowerShellFreeBytes(result.stdout);
}

/**
 * Free bytes on the volume holding `target`, measured now.
 *
 * `platform` is injectable so the Windows branch can be tested deterministically
 * on any host.
 */
export function measureFreeBytes(
  target: string,
  platform: NodeJS.Platform = process.platform,
): FreeSpaceReading {
  if (platform === "win32") {
    const bytes = measureWithPowerShell(target, driveNameFor(target));
    return { bytes, source: "powershell" };
  }

  const stats = statfsSync(target);
  const bytes = Number(stats.bavail) * Number(stats.bsize);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new DiskMeasurementError(
      `statfs returned an unusable free-space value: ${bytes}`,
      target,
    );
  }
  return { bytes, source: "statfs" };
}
