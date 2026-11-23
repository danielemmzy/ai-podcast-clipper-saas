/**
 * Disk preflight.
 *
 * Measured on this machine: C: had 1.01 GB free while this module was written,
 * and a single 10-minute 1080p chunk needs roughly 600 MB. There is no honest
 * way to run the pipeline on "assume it fits", so it refuses up front with the
 * exact shortfall instead of dying halfway through a download.
 *
 * Pure: the caller measures free space and passes it in.
 */

export const MiB = 1024 * 1024;

export type DiskStage = "analysis" | "render" | "localAsr" | "installTools";

/**
 * Working-set estimates. These are upper bounds for a 1080p60 source; a 720p
 * chunk is typically half. The margin covers Windows temp files and pagefile
 * growth, which are not optional.
 */
export const DISK_BUDGET = {
  /** One 10-minute chunk plus its extracted audio and subtitles. */
  chunkWorkingSet: 900 * MiB,
  /** One approved 20–45 s segment plus render intermediates. */
  renderWorkingSet: 160 * MiB,
  /** faster-whisper small int8 model + wheels, if installed later. */
  localAsr: 400 * MiB,
  /** ffmpeg binary. */
  installTools: 200 * MiB,
  /** Never plan to use the last of the disk. */
  safetyMargin: 256 * MiB,
} as const;

export interface DiskRequirement {
  stage: DiskStage;
  requiredBytes: number;
}

export function requirementFor(
  stage: DiskStage,
  includeSafetyMargin = true,
): DiskRequirement {
  const base =
    stage === "analysis"
      ? DISK_BUDGET.chunkWorkingSet
      : stage === "render"
        ? DISK_BUDGET.renderWorkingSet
        : stage === "localAsr"
          ? DISK_BUDGET.localAsr
          : DISK_BUDGET.installTools;

  return {
    stage,
    requiredBytes: base + (includeSafetyMargin ? DISK_BUDGET.safetyMargin : 0),
  };
}

export interface DiskVerdict {
  ok: boolean;
  stage: DiskStage;
  freeBytes: number;
  requiredBytes: number;
  headroomBytes: number;
  shortfallBytes: number;
  message: string;
}

export function formatBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe >= 1024 * MiB) return `${(safe / (1024 * MiB)).toFixed(2)} GB`;
  if (safe >= MiB) return `${(safe / MiB).toFixed(0)} MB`;
  if (safe >= 1024) return `${(safe / 1024).toFixed(0)} KB`;
  return `${safe} B`;
}

export function preflightDisk(input: {
  stage: DiskStage;
  freeBytes: number;
  safetyMarginBytes?: number;
}): DiskVerdict {
  const { stage, freeBytes } = input;

  if (!Number.isFinite(freeBytes) || freeBytes < 0) {
    throw new RangeError(`freeBytes must be >= 0, got ${freeBytes}`);
  }

  const requirement = requirementFor(stage, false);
  const margin = input.safetyMarginBytes ?? DISK_BUDGET.safetyMargin;
  const requiredBytes = requirement.requiredBytes + margin;

  const headroomBytes = freeBytes - requiredBytes;
  const ok = headroomBytes >= 0;

  const message = ok
    ? `${formatBytes(freeBytes)} free; ${formatBytes(requiredBytes)} needed for ${stage}. ${formatBytes(headroomBytes)} headroom.`
    : `Only ${formatBytes(freeBytes)} free but ${formatBytes(requiredBytes)} needed for ${stage} ` +
      `(${formatBytes(requirement.requiredBytes)} working set + ${formatBytes(margin)} safety margin). ` +
      `Free ${formatBytes(-headroomBytes)} or point the media directory at another drive.`;

  return {
    ok,
    stage,
    freeBytes,
    requiredBytes,
    headroomBytes,
    shortfallBytes: ok ? 0 : -headroomBytes,
    message,
  };
}

/**
 * Whether N chunks could be in flight at once. Every additional chunk adds a
 * full working set, not just margin — which is why the pipeline stays at one.
 */
export function canRunConcurrently(freeBytes: number, chunks = 1): boolean {
  if (!Number.isInteger(chunks) || chunks < 1) {
    throw new RangeError(`chunks must be an integer >= 1, got ${chunks}`);
  }
  const required =
    DISK_BUDGET.chunkWorkingSet * chunks + DISK_BUDGET.safetyMargin;
  return freeBytes >= required;
}
