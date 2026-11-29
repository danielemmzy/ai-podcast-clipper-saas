/**
 * Retention policy (T-028), decided without touching storage.
 *
 * Two rules make this safe to run against a real bucket:
 *
 *  - **Only the app's own artefacts, only in the app's namespace.** A row must
 *    name a kind retention is allowed to remove *and* a key under a prefix the
 *    app writes to. Anything else is kept and counted, never deleted.
 *  - **Only a resolved source.** A source with an unfinished candidate, a live
 *    render job, or a non-terminal status keeps its stored copy, because the
 *    next render still needs it.
 *
 * `clip` and `transcript` are deliberately absent from the default kinds: the
 * first is the product, the second is the evidence a second pass re-ranks from.
 *
 * Pure: artefacts and source states come in, a plan comes out. The service owns
 * the deletions.
 */

/** Statuses where nothing is left to render. */
export const RETENTION_IDLE_STATUSES = ["DONE", "REVIEW"] as const;

/** Kinds retention may remove. Intermediates plus the app's source copy. */
export const RETENTION_KINDS = [
  "source-original",
  "chunk-segment",
  "chunk-audio",
] as const;

/** Prefixes the app itself writes to. A key outside these is never deleted. */
export const RETENTION_KEY_PREFIXES = [
  "sources/",
  "chunks/",
  "clips/",
] as const;

export const DAY_MS = 86_400_000;

export interface RetentionPolicy {
  /** Only artefacts at least this old may be removed. `0` means no age gate. */
  maxAgeDays: number;
  deletableKinds: readonly string[];
  allowedKeyPrefixes: readonly string[];
}

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  maxAgeDays: 0,
  deletableKinds: RETENTION_KINDS,
  allowedKeyPrefixes: RETENTION_KEY_PREFIXES,
};

export interface RetentionArtifact {
  id: string;
  sourceId: string;
  kind: string;
  s3Key: string;
  bytes: number;
  /** Epoch milliseconds. */
  createdAt: number;
}

export interface RetentionSourceState {
  sourceId: string;
  status: string;
  /** Candidates awaiting a decision or holding a live render job. */
  unfinished: number;
}

export type RetentionSkip =
  | "not-retained-kind"
  | "outside-namespace"
  | "too-new"
  | "source-unfinished"
  | "source-missing";

export interface RetentionKept {
  reason: RetentionSkip;
  count: number;
  bytes: number;
}

export interface RetentionPlan {
  removable: RetentionArtifact[];
  removableBytes: number;
  kept: RetentionKept[];
  /** Everything the listed sources store, removable or not. */
  storedBytes: number;
}

export interface RetentionPlanInput {
  artifacts: readonly RetentionArtifact[];
  sources: readonly RetentionSourceState[];
  now: number;
  policy?: RetentionPolicy;
}

/**
 * A key is app-owned when it is relative, has no empty/`.`/`..` segment, and
 * starts with a prefix the app writes to. This is the last line of defence
 * against a corrupted row pointing retention at a user's personal object.
 */
export function isAppOwnedKey(
  key: string,
  prefixes: readonly string[] = RETENTION_KEY_PREFIXES,
): boolean {
  if (key.length === 0 || key.trim() !== key) return false;
  if (key.startsWith("/") || key.includes("\\") || key.includes("://")) {
    return false;
  }
  const parts = key.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return false;
  }
  return prefixes.some((prefix) => key.startsWith(prefix));
}

function isIdle(state: RetentionSourceState): boolean {
  return (
    (RETENTION_IDLE_STATUSES as readonly string[]).includes(state.status) &&
    state.unfinished === 0
  );
}

export function planRetention(input: RetentionPlanInput): RetentionPlan {
  const { artifacts, sources, now } = input;
  const policy = input.policy ?? DEFAULT_RETENTION_POLICY;

  if (!Number.isFinite(now)) {
    throw new RangeError(`now must be finite, got ${now}`);
  }
  if (!Number.isFinite(policy.maxAgeDays) || policy.maxAgeDays < 0) {
    throw new RangeError(
      `maxAgeDays must be finite and >= 0, got ${policy.maxAgeDays}`,
    );
  }

  const cutoff = now - policy.maxAgeDays * DAY_MS;
  const stateBySource = new Map(
    sources.map((state) => [state.sourceId, state]),
  );
  const deletableKinds = new Set(policy.deletableKinds);

  const removable: RetentionArtifact[] = [];
  const kept = new Map<RetentionSkip, RetentionKept>();
  let storedBytes = 0;

  const keep = (artifact: RetentionArtifact, reason: RetentionSkip): void => {
    const entry = kept.get(reason) ?? { reason, count: 0, bytes: 0 };
    entry.count += 1;
    entry.bytes += artifact.bytes;
    kept.set(reason, entry);
  };

  for (const artifact of artifacts) {
    storedBytes += artifact.bytes;

    if (!deletableKinds.has(artifact.kind)) {
      keep(artifact, "not-retained-kind");
      continue;
    }
    if (!isAppOwnedKey(artifact.s3Key, policy.allowedKeyPrefixes)) {
      keep(artifact, "outside-namespace");
      continue;
    }

    const state = stateBySource.get(artifact.sourceId);
    if (state === undefined) {
      keep(artifact, "source-missing");
      continue;
    }
    if (!isIdle(state)) {
      keep(artifact, "source-unfinished");
      continue;
    }
    if (artifact.createdAt > cutoff) {
      keep(artifact, "too-new");
      continue;
    }

    removable.push(artifact);
  }

  return {
    removable,
    removableBytes: removable.reduce(
      (sum, artifact) => sum + artifact.bytes,
      0,
    ),
    kept: [...kept.values()].sort((a, b) => b.bytes - a.bytes),
    storedBytes,
  };
}

/** The order in which a kept group explains why nothing can be removed. */
const EXPLAIN_ORDER: readonly RetentionSkip[] = [
  "source-unfinished",
  "source-missing",
  "outside-namespace",
  "too-new",
  "not-retained-kind",
];

/** One honest sentence about why a plan is empty. */
export function explainEmptyPlan(plan: RetentionPlan): string {
  if (plan.kept.length === 0) {
    return "There is nothing stored for this source.";
  }
  const byReason = new Map(plan.kept.map((entry) => [entry.reason, entry]));
  const reason = EXPLAIN_ORDER.find((candidate) => byReason.has(candidate));
  switch (reason) {
    case "source-unfinished":
      return "Candidates are still awaiting a decision or a render, so the stored copy is still needed.";
    case "too-new":
      return "The stored copy is newer than the retention window.";
    case "not-retained-kind":
      return "Only intermediates and the app's source copy are eligible; clips and transcripts are always kept.";
    case "outside-namespace":
      return "The stored key is outside the app's own namespace, so retention refuses to touch it.";
    case "source-missing":
      return "The source row is gone, so retention cannot prove the artefact is safe to remove.";
    default:
      return "There is nothing eligible for retention.";
  }
}
