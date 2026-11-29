/**
 * The B2 storage budget (T-029), decided before a byte is uploaded.
 *
 * Backblaze's free allowance is 10 GB. The guard is deliberately pessimistic:
 * it blocks only when `used + incoming` would *exceed* the allowance, and it
 * warns from 90% so the operator has time to prune before a render fails.
 *
 * Nothing here deletes. The report names what could be pruned, and the per-source
 * retention sweep (T-028) decides whether removal is actually safe.
 *
 * Pure: byte counts come in, a verdict comes out.
 */

import { formatBytes } from "./disk.ts";
import { RETENTION_KINDS } from "./retention.ts";

/** Backblaze bills GB as 10^9 bytes, so this is the conservative allowance. */
export const B2_FREE_ALLOWANCE_BYTES = 10_000_000_000;

/** Report `warn` from here, before the hard refusal. */
export const STORAGE_WARN_RATIO = 0.9;

export type StorageLevel = "ok" | "warn" | "full";

export interface StorageBudgetInput {
  usedBytes: number;
  incomingBytes?: number;
  allowanceBytes?: number;
}

export interface StorageBudget {
  /** `false` only when the incoming bytes would exceed the allowance. */
  ok: boolean;
  level: StorageLevel;
  usedBytes: number;
  incomingBytes: number;
  afterBytes: number;
  allowanceBytes: number;
  /** Negative when the plan is over the allowance. */
  headroomBytes: number;
  /** `afterBytes / allowanceBytes`, clamped to [0, ∞). */
  usedRatio: number;
  message: string;
}

function assertBytes(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be finite and >= 0, got ${value}`);
  }
}

export function planStorageBudget(input: StorageBudgetInput): StorageBudget {
  const allowanceBytes = input.allowanceBytes ?? B2_FREE_ALLOWANCE_BYTES;
  assertBytes("allowanceBytes", allowanceBytes);
  if (allowanceBytes === 0) {
    throw new RangeError("allowanceBytes must be greater than 0");
  }

  const usedBytes = input.usedBytes;
  const incomingBytes = input.incomingBytes ?? 0;
  assertBytes("usedBytes", usedBytes);
  assertBytes("incomingBytes", incomingBytes);

  const afterBytes = usedBytes + incomingBytes;
  const headroomBytes = allowanceBytes - afterBytes;
  const usedRatio = afterBytes / allowanceBytes;

  const base = {
    usedBytes,
    incomingBytes,
    afterBytes,
    allowanceBytes,
    headroomBytes,
    usedRatio,
  };

  if (afterBytes > allowanceBytes) {
    return {
      ...base,
      ok: false,
      level: "full",
      message:
        `Storage would reach ${formatBytes(afterBytes)} against a ` +
        `${formatBytes(allowanceBytes)} free allowance: ` +
        `${formatBytes(afterBytes - allowanceBytes)} over. ` +
        "Nothing was uploaded. Prune stored artefacts first.",
    };
  }

  if (usedRatio >= STORAGE_WARN_RATIO) {
    return {
      ...base,
      ok: true,
      level: "warn",
      message:
        `Storage is at ${formatBytes(afterBytes)} of ${formatBytes(allowanceBytes)} ` +
        `(${Math.round(usedRatio * 100)}%). Prune soon to stay inside the free allowance.`,
    };
  }

  return {
    ...base,
    ok: true,
    level: "ok",
    message:
      `Storage is at ${formatBytes(afterBytes)} of ${formatBytes(allowanceBytes)} ` +
      `(${Math.round(usedRatio * 100)}%).`,
  };
}

export interface PrunableGroup {
  kind: string;
  bytes: number;
  count: number;
}

/**
 * Group retention-eligible artefacts by kind. Only the kinds retention may
 * remove are counted, so the report never suggests deleting a clip or a
 * transcript.
 */
export function summarizePrunable(
  artifacts: readonly { kind: string; bytes: number }[],
  kinds: readonly string[] = RETENTION_KINDS,
): PrunableGroup[] {
  const allowed = new Set(kinds);
  const groups = new Map<string, PrunableGroup>();

  for (const artifact of artifacts) {
    if (!allowed.has(artifact.kind)) continue;
    const group = groups.get(artifact.kind) ?? {
      kind: artifact.kind,
      bytes: 0,
      count: 0,
    };
    group.bytes += artifact.bytes;
    group.count += 1;
    groups.set(artifact.kind, group);
  }

  return [...groups.values()].sort((a, b) => b.bytes - a.bytes);
}
