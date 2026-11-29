/**
 * The retention sweep (T-028), ordered so a failure never destroys evidence.
 *
 * The sweep is explicitly confirmed, per source, and it removes the object
 * **before** its row. That order is deliberate: an interrupted sweep leaves a
 * row pointing at a missing object, which the next sweep re-plans and finishes
 * (DeleteObject is idempotent). Deleting the row first would leave an orphaned
 * object the app can no longer name.
 *
 * The service never decides what is eligible — `planRetention` does. It only
 * executes the plan, records per-item failures instead of aborting the batch,
 * and stops at a fixed cap so one click cannot delete an unbounded amount.
 */

import {
  DEFAULT_RETENTION_POLICY,
  explainEmptyPlan,
  planRetention,
} from "../lib/pipeline/retention.ts";
import type {
  RetentionArtifact,
  RetentionPlan,
  RetentionPolicy,
} from "../lib/pipeline/retention.ts";
import type { RetentionStore } from "./retention-store.ts";

/** Most artefacts one confirmed sweep will remove; the rest wait for the next. */
export const MAX_RETENTION_PER_RUN = 200;

export interface RetentionObjectRemover {
  /** Throws on a real transport error; a missing key is success (S3 semantics). */
  remove(key: string): Promise<void>;
}

export interface RetentionServicePorts {
  store: RetentionStore;
  objects: RetentionObjectRemover;
  policy?: RetentionPolicy;
  now?: () => number;
}

export type RetentionFailureCode =
  | "SOURCE_NOT_FOUND"
  | "CONFIRMATION_REQUIRED"
  | "INVALID_POLICY";

export interface RetentionFailure {
  artifactId: string;
  key: string;
  message: string;
}

export interface RetentionPreview {
  sourceStatus: string;
  plan: RetentionPlan;
  /** Set only when nothing can be removed, so the UI can say why. */
  explanation: string | null;
}

export type RetentionPreviewResult =
  | ({ ok: true } & RetentionPreview)
  | { ok: false; code: RetentionFailureCode; message: string };

export type RetentionRunResult =
  | {
      ok: true;
      plan: RetentionPlan;
      attempted: number;
      removed: number;
      removedBytes: number;
      failures: RetentionFailure[];
      /** Removable artefacts left for a later sweep because of the cap. */
      deferred: number;
    }
  | { ok: false; code: RetentionFailureCode; message: string };

export interface RetentionPreviewInput {
  sourceId: string;
  userId: string;
  /** Overrides the default window for this sweep. `0` means no age gate. */
  maxAgeDays?: number;
}

export interface RetentionService {
  preview(input: RetentionPreviewInput): Promise<RetentionPreviewResult>;
  run(
    input: RetentionPreviewInput & { confirm: boolean },
  ): Promise<RetentionRunResult>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createRetentionService(
  ports: RetentionServicePorts,
): RetentionService {
  const now = ports.now ?? Date.now;
  const basePolicy = ports.policy ?? DEFAULT_RETENTION_POLICY;

  function resolvePolicy(
    maxAgeDays: number | undefined,
  ): { ok: true; policy: RetentionPolicy } | { ok: false; message: string } {
    if (maxAgeDays === undefined) return { ok: true, policy: basePolicy };
    if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) {
      return {
        ok: false,
        message: `The retention window must be a finite number of days >= 0, got ${maxAgeDays}.`,
      };
    }
    return { ok: true, policy: { ...basePolicy, maxAgeDays } };
  }

  async function loadPlan(
    input: { sourceId: string; userId: string },
    policy: RetentionPolicy,
  ): Promise<{ status: string; plan: RetentionPlan } | null> {
    const state = await ports.store.loadSourceState(input);
    if (state === null) return null;

    const artifacts = await ports.store.listArtifacts(input);
    const plan = planRetention({
      artifacts,
      sources: [state],
      now: now(),
      policy,
    });
    return { status: state.status, plan };
  }

  return {
    async preview(input) {
      const resolved = resolvePolicy(input.maxAgeDays);
      if (!resolved.ok) {
        return { ok: false, code: "INVALID_POLICY", message: resolved.message };
      }

      const loaded = await loadPlan(input, resolved.policy);
      if (loaded === null) {
        return {
          ok: false,
          code: "SOURCE_NOT_FOUND",
          message: `Source ${input.sourceId} does not exist for this account.`,
        };
      }

      return {
        ok: true,
        sourceStatus: loaded.status,
        plan: loaded.plan,
        explanation:
          loaded.plan.removable.length === 0
            ? explainEmptyPlan(loaded.plan)
            : null,
      };
    },

    async run(input) {
      if (!input.confirm) {
        return {
          ok: false,
          code: "CONFIRMATION_REQUIRED",
          message:
            "Deleting stored artefacts cannot be undone. Confirm the sweep explicitly to proceed.",
        };
      }

      const resolved = resolvePolicy(input.maxAgeDays);
      if (!resolved.ok) {
        return { ok: false, code: "INVALID_POLICY", message: resolved.message };
      }

      const loaded = await loadPlan(input, resolved.policy);
      if (loaded === null) {
        return {
          ok: false,
          code: "SOURCE_NOT_FOUND",
          message: `Source ${input.sourceId} does not exist for this account.`,
        };
      }

      const { plan } = loaded;
      const batch = plan.removable.slice(0, MAX_RETENTION_PER_RUN);

      let removed = 0;
      let removedBytes = 0;
      const failures: RetentionFailure[] = [];

      for (const artifact of batch) {
        const failure = await removeOne(input, artifact);
        if (failure === null) {
          removed += 1;
          removedBytes += artifact.bytes;
        } else {
          failures.push(failure);
        }
      }

      return {
        ok: true,
        plan,
        attempted: batch.length,
        removed,
        removedBytes,
        failures,
        deferred: plan.removable.length - batch.length,
      };

      async function removeOne(
        scope: { sourceId: string; userId: string },
        artifact: RetentionArtifact,
      ): Promise<RetentionFailure | null> {
        try {
          await ports.objects.remove(artifact.s3Key);
        } catch (error) {
          // The object is still there, so the row stays too and the next sweep
          // sees the same artefact.
          return {
            artifactId: artifact.id,
            key: artifact.s3Key,
            message: `The stored object could not be deleted: ${messageOf(error)}`,
          };
        }

        const rowRemoved = await ports.store.removeArtifact({
          artifactId: artifact.id,
          sourceId: scope.sourceId,
          userId: scope.userId,
        });
        if (!rowRemoved) {
          return {
            artifactId: artifact.id,
            key: artifact.s3Key,
            message:
              "The stored object was deleted but its database row was already gone.",
          };
        }

        return null;
      }
    },
  };
}
