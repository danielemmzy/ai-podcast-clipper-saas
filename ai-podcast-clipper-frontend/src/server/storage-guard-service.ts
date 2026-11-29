/**
 * The storage guard (T-029).
 *
 * Before an upload the guard reports current usage against the free allowance
 * and, when it is close or over, names the sources whose stored artefacts could
 * be pruned. It never deletes anything: the operator runs the T-028 sweep on a
 * source after seeing the plan.
 *
 * The guard reuses `planRetention`, so "prunable" means the same thing here as
 * it does in the retention panel: app-owned intermediates of an idle source.
 */

import { planRetention } from "../lib/pipeline/retention.ts";
import type {
  RetentionPlan,
  RetentionSourceState,
} from "../lib/pipeline/retention.ts";
import {
  planStorageBudget,
  summarizePrunable,
} from "../lib/pipeline/storage-budget.ts";
import type {
  PrunableGroup,
  StorageBudget,
} from "../lib/pipeline/storage-budget.ts";
import type { RetentionStore } from "./retention-store.ts";
import type { StorageUsageReader } from "./storage-usage.ts";

export interface StorageGuardPorts {
  usage: StorageUsageReader;
  retention: RetentionStore;
  allowanceBytes?: number;
  now?: () => number;
}

export interface PrunableSource {
  sourceId: string;
  title: string | null;
  status: string;
  removableBytes: number;
  removableCount: number;
}

export interface PrunableReport {
  groups: PrunableGroup[];
  totalBytes: number;
  sources: PrunableSource[];
}

export interface StorageReport {
  budget: StorageBudget;
  prunable: PrunableReport;
}

export type StorageCheckResult =
  | ({ ok: true } & StorageReport)
  | ({
      ok: false;
      code: "OVER_ALLOWANCE";
      message: string;
    } & StorageReport);

export interface StorageGuardService {
  check(input: {
    userId: string;
    incomingBytes?: number;
  }): Promise<StorageCheckResult>;
}

export function createStorageGuardService(
  ports: StorageGuardPorts,
): StorageGuardService {
  const now = ports.now ?? Date.now;

  async function prunableFor(userId: string): Promise<PrunableReport> {
    const sources = await ports.usage.sources(userId);
    const removable: RetentionPlan["removable"] = [];
    const rows: PrunableSource[] = [];

    for (const source of sources) {
      const state: RetentionSourceState | null =
        await ports.retention.loadSourceState({
          sourceId: source.id,
          userId,
        });
      if (state === null) continue;

      const artifacts = await ports.retention.listArtifacts({
        sourceId: source.id,
        userId,
      });
      const plan = planRetention({
        artifacts,
        sources: [state],
        now: now(),
      });

      if (plan.removable.length === 0) continue;

      removable.push(...plan.removable);
      rows.push({
        sourceId: source.id,
        title: source.title,
        status: source.status,
        removableBytes: plan.removableBytes,
        removableCount: plan.removable.length,
      });
    }

    rows.sort((a, b) => b.removableBytes - a.removableBytes);

    return {
      groups: summarizePrunable(removable),
      totalBytes: removable.reduce((sum, artifact) => sum + artifact.bytes, 0),
      sources: rows,
    };
  }

  return {
    async check({ userId, incomingBytes = 0 }) {
      const usedBytes = await ports.usage.totalBytes(userId);
      const budget = planStorageBudget({
        usedBytes,
        incomingBytes,
        ...(ports.allowanceBytes === undefined
          ? {}
          : { allowanceBytes: ports.allowanceBytes }),
      });
      const prunable = await prunableFor(userId);

      if (!budget.ok) {
        return {
          ok: false,
          code: "OVER_ALLOWANCE",
          message: budget.message,
          budget,
          prunable,
        };
      }

      return { ok: true, budget, prunable };
    },
  };
}
