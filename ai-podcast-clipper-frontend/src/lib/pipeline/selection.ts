/**
 * The candidate pipeline: validate → cap per chunk → de-duplicate → rank.
 *
 * Each step already lived in its own module; this is the only place that puts
 * them in order and enforces the product contract around them:
 *
 *  - a candidate that fails validation never reaches ranking
 *  - a chunk contributes at most `maxPerChunk` (hard ceiling 3)
 *  - overlap above 50% merges into the higher-scoring candidate
 *  - the final set is deterministic, diversity-aware and capped to 3–8
 *
 * Pure: no DB, no network, no clock, no randomness. The same drafts always
 * produce the same selection, which is what makes the evaluation comparable.
 */

import type { CandidateDraft } from "../contracts.ts";
import { dedupeCandidates } from "./dedupe.ts";
import type { MergeRecord } from "./dedupe.ts";
import {
  DEFAULT_WEIGHTS,
  briefMatchScore,
  capPerChunk,
  rankAndSelect,
  scoreCandidate,
} from "./ranking.ts";
import type { RankSignals, RankWeights } from "./ranking.ts";
import type { TimedWord } from "./types.ts";
import { validateCandidate } from "./validate.ts";
import type { ValidationIssue } from "./validate.ts";

export const MIN_TARGET_CLIPS = 3;
export const MAX_TARGET_CLIPS = 8;
export const HARD_MAX_PER_CHUNK = 3;
export const DEFAULT_MIN_GAP_SEC = 30;

/** Candidate ids are assigned before this module; drafts keep their chunk. */
export interface DraftCandidate {
  id: string;
  chunkId: string;
  chunkStartSec: number;
  chunkEndSec: number;
  draft: CandidateDraft;
}

export interface SelectionContext {
  /** Real source duration, from the adapter probe. */
  durationSec: number;
  minClipSec: number;
  maxClipSec: number;
  /** Requested count; clamped into [3, 8]. */
  targetClips: number;
  /** Hard ceiling is 3. Defaults to 3. */
  maxPerChunk?: number;
  /** Word timings for boundary snapping. */
  words?: TimedWord[];
  brief?: string;
  minGapSec?: number;
  weights?: RankWeights;
}

export interface SelectedCandidate {
  id: string;
  chunkId: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  score: number;
  rank: number;
  signals: RankSignals;
  draft: CandidateDraft;
}

export interface RejectedCandidate {
  id: string;
  chunkId: string;
  issues: ValidationIssue[];
}

export interface SelectionResult {
  /** The clamped target actually used. */
  target: number;
  selected: SelectedCandidate[];
  rejected: RejectedCandidate[];
  /** Valid candidates dropped only because their chunk already had 3. */
  capped: string[];
  merged: MergeRecord[];
}

interface ScoredDraft {
  input: DraftCandidate;
  startSec: number;
  endSec: number;
  durationSec: number;
  score: number;
  signals: RankSignals;
  text: string;
}

export function clampTargetClips(value: number): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`targetClips must be finite, got ${value}`);
  }
  return Math.min(
    MAX_TARGET_CLIPS,
    Math.max(MIN_TARGET_CLIPS, Math.trunc(value)),
  );
}

function assertMaxPerChunk(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > HARD_MAX_PER_CHUNK) {
    throw new RangeError(
      `maxPerChunk must be an integer in [1, ${HARD_MAX_PER_CHUNK}], got ${value}`,
    );
  }
}

function draftText(draft: CandidateDraft): string {
  return `${draft.hook} ${draft.title} ${draft.description}`;
}

/**
 * The words a candidate actually quotes, for text-aware merging.
 *
 * The quoted excerpt is the strongest signal that two proposals are the same
 * moment; the hook and title are the model's summary and may differ between two
 * runs on the same audio. Falling back to the summary keeps a candidate without
 * an excerpt mergeable at all.
 */
function mergeText(draft: CandidateDraft): string {
  const excerpt =
    typeof draft.evidence?.transcript === "string"
      ? draft.evidence.transcript
      : "";
  return `${excerpt.trim()} ${draft.hook} ${draft.title}`.trim();
}

function outsideChunk(draft: DraftCandidate): boolean {
  const tolerance = 2;
  return (
    draft.draft.startSec < draft.chunkStartSec - tolerance ||
    draft.draft.endSec > draft.chunkEndSec + tolerance
  );
}

/**
 * Run the whole selection. The returned `target` is the clamped value, so the
 * caller can persist exactly what was applied rather than what was requested.
 */
export function selectCandidates(
  drafts: readonly DraftCandidate[],
  context: SelectionContext,
): SelectionResult {
  const target = clampTargetClips(context.targetClips);
  const maxPerChunk = context.maxPerChunk ?? HARD_MAX_PER_CHUNK;
  assertMaxPerChunk(maxPerChunk);

  const minGapSec = context.minGapSec ?? DEFAULT_MIN_GAP_SEC;
  if (!Number.isFinite(minGapSec) || minGapSec < 0) {
    throw new RangeError(`minGapSec must be finite and >= 0, got ${minGapSec}`);
  }

  const weights = context.weights ?? DEFAULT_WEIGHTS;
  const brief = context.brief;

  const scored: ScoredDraft[] = [];
  const rejected: RejectedCandidate[] = [];

  for (const input of drafts) {
    if (outsideChunk(input)) {
      rejected.push({
        id: input.id,
        chunkId: input.chunkId,
        issues: [
          {
            code: "outside-source",
            message: `candidate ${input.draft.startSec}-${input.draft.endSec} lies outside chunk ${input.chunkId} (${input.chunkStartSec}-${input.chunkEndSec})`,
          },
        ],
      });
      continue;
    }

    const validation = validateCandidate(
      { startSec: input.draft.startSec, endSec: input.draft.endSec },
      {
        durationSec: context.durationSec,
        minClipSec: context.minClipSec,
        maxClipSec: context.maxClipSec,
        ...(context.words === undefined ? {} : { words: context.words }),
      },
    );

    if (!validation.ok || validation.candidate === null) {
      rejected.push({
        id: input.id,
        chunkId: input.chunkId,
        issues: validation.issues,
      });
      continue;
    }

    const text = draftText(input.draft);
    const signals: RankSignals = {
      ...input.draft.signals,
      briefMatch: briefMatchScore(text, brief),
    };

    scored.push({
      input,
      startSec: validation.candidate.startSec,
      endSec: validation.candidate.endSec,
      durationSec: validation.candidate.durationSec,
      score: scoreCandidate(signals, weights),
      signals,
      text,
    });
  }

  /* 1. Per-chunk cap, with an explicit id tie-break for determinism. */
  const byChunk = new Map<string, ScoredDraft[]>();
  for (const entry of scored) {
    const group = byChunk.get(entry.input.chunkId) ?? [];
    group.push(entry);
    byChunk.set(entry.input.chunkId, group);
  }

  const capped: string[] = [];
  const survivors: ScoredDraft[] = [];

  for (const group of byChunk.values()) {
    const ordered = [...group].sort(
      (a, b) =>
        b.score - a.score ||
        a.startSec - b.startSec ||
        a.input.id.localeCompare(b.input.id),
    );
    const kept = capPerChunk(ordered, maxPerChunk);
    const keptSet = new Set(kept);

    for (const entry of ordered) {
      if (!keptSet.has(entry)) capped.push(entry.input.id);
    }
    survivors.push(...kept);
  }

  /* 2. Cross-chunk de-duplication.
   *
   * Overlap, near-identical text within a few seconds, and abutting windows that
   * split one sentence are all the same moment. A seam merge widens the survivor
   * to the union, so the cap it must respect is the product's clip maximum. */
  const deduped = dedupeCandidates(
    survivors.map((entry) => ({
      id: entry.input.id,
      startSec: entry.startSec,
      endSec: entry.endSec,
      score: entry.score,
      text: mergeText(entry.input.draft),
    })),
    { threshold: 0.5, maxMergedDurationSec: context.maxClipSec },
  );

  const byId = new Map(survivors.map((entry) => [entry.input.id, entry]));

  const rankable = deduped.kept.flatMap((kept) => {
    const entry = byId.get(kept.id);
    if (entry === undefined) return [];
    return [
      {
        id: kept.id,
        startSec: kept.startSec,
        endSec: kept.endSec,
        durationSec: Math.round((kept.endSec - kept.startSec) * 1_000) / 1_000,
        signals: entry.signals,
        text: entry.text,
      },
    ];
  });

  /* 3. Deterministic, diversity-aware selection, capped to the target. */
  const ranked = rankAndSelect(rankable, {
    limit: target,
    minGapSec,
    weights,
    ...(brief === undefined ? {} : { brief }),
  });

  const selected = ranked.flatMap((entry) => {
    const survivor = byId.get(entry.id);
    if (survivor === undefined) return [];
    return [
      {
        id: entry.id,
        chunkId: survivor.input.chunkId,
        startSec: survivor.startSec,
        endSec: survivor.endSec,
        durationSec: survivor.durationSec,
        score: entry.score,
        rank: entry.rank,
        signals: entry.signals,
        draft: survivor.input.draft,
      },
    ];
  });

  return {
    target,
    selected,
    rejected,
    capped,
    merged: deduped.merged,
  };
}
