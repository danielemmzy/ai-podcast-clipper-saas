/**
 * Candidate scoring and diverse selection.
 *
 * Deterministic on purpose: no model, no randomness, no network. Given the same
 * evidence the ranker always returns the same order, which is what makes the
 * evaluation in Phase 7 comparable between versions.
 *
 * Signals are evidence, never proof — a loud peak alone must not promote a
 * candidate. Weights live in one object so they can be tuned and tested.
 */

export interface RankSignals {
  /** Transcript evidence: a story, a question+answer, a claim, a punchline. */
  transcript: number;
  /** Audio evidence: laughter, shouting, sudden silence, loudness delta. */
  audio: number;
  /** Visual evidence: scene change, reaction shot, on-screen event. */
  visual: number;
  /** Audience evidence: chat density spike. Zero when no chat is available. */
  chat: number;
  /** The model's own confidence in the moment. */
  modelConfidence: number;
  /** Lexical agreement with the operator's brief. */
  briefMatch: number;
}

export interface RankWeights {
  transcript: number;
  audio: number;
  visual: number;
  chat: number;
  modelConfidence: number;
  briefMatch: number;
}

/** Must sum to 1.0 so a score is directly comparable to a confidence. */
export const DEFAULT_WEIGHTS: RankWeights = {
  transcript: 0.32,
  audio: 0.15,
  visual: 0.1,
  chat: 0.13,
  modelConfidence: 0.25,
  briefMatch: 0.05,
};

export interface RankableCandidate {
  id: string;
  startSec: number;
  endSec: number;
  signals: RankSignals;
  /** Hook + title + description, used only for brief matching. */
  text: string;
}

export interface RankedCandidate {
  id: string;
  score: number;
  rank: number;
  signals: RankSignals;
}

export interface RankOptions {
  limit: number;
  /** Minimum distance between two selected clips' start times. */
  minGapSec?: number;
  weights?: RankWeights;
  brief?: string;
}

const DEFAULT_MIN_GAP_SEC = 30;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export function normaliseWeights(weights: RankWeights): RankWeights {
  const total =
    weights.transcript +
    weights.audio +
    weights.visual +
    weights.chat +
    weights.modelConfidence +
    weights.briefMatch;

  if (!Number.isFinite(total) || total <= 0) {
    throw new RangeError("weights must sum to a positive number");
  }

  return {
    transcript: weights.transcript / total,
    audio: weights.audio / total,
    visual: weights.visual / total,
    chat: weights.chat / total,
    modelConfidence: weights.modelConfidence / total,
    briefMatch: weights.briefMatch / total,
  };
}

export function scoreCandidate(
  signals: RankSignals,
  weights: RankWeights = DEFAULT_WEIGHTS,
): number {
  const w = normaliseWeights(weights);
  return clamp01(
    w.transcript * clamp01(signals.transcript) +
      w.audio * clamp01(signals.audio) +
      w.visual * clamp01(signals.visual) +
      w.chat * clamp01(signals.chat) +
      w.modelConfidence * clamp01(signals.modelConfidence) +
      w.briefMatch * clamp01(signals.briefMatch),
  );
}

const STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "for",
  "with",
  "that",
  "this",
  "is",
  "are",
  "be",
  "it",
  "as",
  "at",
  "by",
  "from",
  "me",
  "my",
  "find",
  "show",
  "give",
  "get",
  "most",
  "moments",
  "moment",
  "clips",
  "clip",
  "best",
]);

function tokenise(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !STOP_WORDS.has(token));
}

/**
 * Fraction of the brief's meaningful words that appear in the candidate text.
 * Deliberately lexical: no embeddings, no extra API call, fully testable.
 */
export function briefMatchScore(text: string, brief?: string): number {
  if (brief === undefined || brief.trim().length === 0) return 0;

  const briefTokens = tokenise(brief);
  if (briefTokens.length === 0) return 0;

  const textTokens = new Set(tokenise(text));
  let hits = 0;
  for (const token of briefTokens) {
    if (textTokens.has(token)) hits += 1;
  }
  return hits / briefTokens.length;
}

/**
 * Score, order, then select with a minimum time gap so eight clips are not all
 * taken from one three-minute burst. If the gap is too strict to reach `limit`,
 * it relaxes rather than returning fewer clips than requested.
 */
export function rankAndSelect(
  candidates: readonly RankableCandidate[],
  options: RankOptions,
): RankedCandidate[] {
  const { limit } = options;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError(`limit must be an integer >= 0, got ${limit}`);
  }
  if (limit === 0 || candidates.length === 0) return [];

  const minGapSec = options.minGapSec ?? DEFAULT_MIN_GAP_SEC;
  const weights = options.weights ?? DEFAULT_WEIGHTS;

  const scored = candidates.map((candidate) => {
    const withBrief: RankSignals = {
      ...candidate.signals,
      briefMatch: briefMatchScore(candidate.text, options.brief),
    };
    return {
      candidate,
      score: scoreCandidate(withBrief, weights),
      signals: withBrief,
    };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.candidate.startSec - b.candidate.startSec ||
      a.candidate.id.localeCompare(b.candidate.id),
  );

  const selected: typeof scored = [];
  const selectedIds = new Set<string>();

  const take = (entry: (typeof scored)[number], gapSec: number): boolean => {
    if (selectedIds.has(entry.candidate.id)) return false;
    const tooClose = selected.some(
      (chosen) =>
        Math.abs(chosen.candidate.startSec - entry.candidate.startSec) < gapSec,
    );
    if (tooClose) return false;
    selected.push(entry);
    selectedIds.add(entry.candidate.id);
    return true;
  };

  for (const entry of scored) {
    if (selected.length >= limit) break;
    take(entry, minGapSec);
  }

  // Relax the gap rather than under-deliver, but never repeat a candidate.
  if (selected.length < limit) {
    for (const entry of scored) {
      if (selected.length >= limit) break;
      take(entry, 0);
    }
  }

  return selected
    .sort((a, b) => b.score - a.score || a.candidate.startSec - b.candidate.startSec)
    .map((entry, index) => ({
      id: entry.candidate.id,
      score: entry.score,
      rank: index + 1,
      signals: entry.signals,
    }));
}

/** Cap a chunk's proposals before they ever reach the database. */
export function capPerChunk<T extends { score: number; startSec: number }>(
  candidates: readonly T[],
  maxPerChunk: number,
): T[] {
  if (!Number.isInteger(maxPerChunk) || maxPerChunk < 1) {
    throw new RangeError(`maxPerChunk must be an integer >= 1, got ${maxPerChunk}`);
  }
  return [...candidates]
    .sort((a, b) => b.score - a.score || a.startSec - b.startSec)
    .slice(0, maxPerChunk);
}
