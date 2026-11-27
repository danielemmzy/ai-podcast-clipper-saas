/**
 * Turning raw chunk observations into comparable evidence (T-021, Node side).
 *
 * The worker measures; this module decides what those measurements mean. That
 * split is deliberate: the Python side stays perception-only, and the numbers
 * that feed ranking are computed by deterministic TypeScript that can be tested
 * without a GPU, a model or a media file.
 *
 * Three rules:
 *
 *  1. **Evidence is relative, not absolute.** Loudness is mapped from a -60
 *     dBFS floor, scene cuts become a rate per minute, chat becomes messages
 *     per minute. A number means the same thing in a quiet podcast and a loud
 *     stream.
 *  2. **One spike is not a moment.** Audio uses the 95th percentile, so a
 *     single door slam cannot lift a chunk on its own.
 *  3. **Out-of-range data is a bug.** A timestamp more than two seconds outside
 *     its chunk is refused instead of silently filtered.
 *
 * Remote extraction itself is blocked on the GPU approval (O-06); this module
 * is the contract and interpretation half of T-021.
 */

import { ChunkObservationsSchema } from "../contracts.ts";
import type { ChunkObservations } from "../contracts.ts";
import { RANGE_TOLERANCE_SEC } from "../sources/base.ts";

/** Below this, audio is treated as silence. */
export const AUDIO_FLOOR_DBFS = -60;

/** Cuts per minute at which `visualChange` saturates. */
export const SCENE_SATURATION_PER_MIN = 12;

/** Messages per minute at which `chatDensity` saturates. */
export const CHAT_SATURATION_PER_MIN = 60;

export class SignalContractError extends Error {
  readonly chunkId: string;
  readonly detail: string;

  constructor(chunkId: string, detail: string) {
    super(`Chunk ${chunkId} produced invalid observations: ${detail}`);
    this.name = "SignalContractError";
    this.chunkId = chunkId;
    this.detail = detail;
  }
}

export interface ChunkWindow {
  startSec: number;
  endSec: number;
}

export interface ChunkSignalNotes {
  audio: string;
  visual: string;
  /** `null` when the source has no chat at all. */
  chat: string | null;
}

export interface ChunkSignalSummary {
  chunkId: string;
  durationSec: number;
  sceneCount: number;
  sceneRatePerMin: number;
  /** Highest sample, kept for `Chunk.rmsPeak`. `null` when there is no audio. */
  rmsPeakDbfs: number | null;
  /** 95th-percentile loudness mapped to 0..1. */
  audioEnergy: number;
  /** Scene-cut rate mapped to 0..1. */
  visualChange: number;
  /** Chat rate mapped to 0..1, or 0 when absent. */
  chatDensity: number;
  notes: ChunkSignalNotes;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Nearest-rank percentile; `p` is 0..1. Deterministic for a given input. */
export function percentile(
  values: readonly number[],
  p: number,
): number | null {
  if (values.length === 0) return null;
  if (!Number.isFinite(p) || p < 0 || p > 1) {
    throw new RangeError(`percentile must be in [0, 1], got ${p}`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(p * sorted.length) - 1),
  );
  return sorted[index] ?? null;
}

export function normaliseDbfs(dbfs: number): number {
  if (!Number.isFinite(dbfs) || dbfs <= AUDIO_FLOOR_DBFS) return 0;
  if (dbfs >= 0) return 1;
  return clamp01((dbfs - AUDIO_FLOOR_DBFS) / -AUDIO_FLOOR_DBFS);
}

function ratePerMinute(count: number, durationSec: number): number {
  return (count / durationSec) * 60;
}

function assertWindow(chunkId: string, window: ChunkWindow): void {
  if (!Number.isFinite(window.startSec) || window.startSec < 0) {
    throw new SignalContractError(
      chunkId,
      "window start must be finite and >= 0",
    );
  }
  if (!Number.isFinite(window.endSec) || window.endSec <= window.startSec) {
    throw new SignalContractError(
      chunkId,
      "window end must be greater than start",
    );
  }
}

function assertInside(
  chunkId: string,
  atSec: number,
  window: ChunkWindow,
  label: string,
): void {
  if (
    atSec < window.startSec - RANGE_TOLERANCE_SEC ||
    atSec > window.endSec + RANGE_TOLERANCE_SEC
  ) {
    throw new SignalContractError(
      chunkId,
      `${label} at ${atSec} is outside [${window.startSec}, ${window.endSec}]`,
    );
  }
}

function formatDbfs(value: number | null): string {
  return value === null ? "no audio samples" : `${value.toFixed(1)} dBFS`;
}

/**
 * Validate, filter and summarise one chunk's observations.
 *
 * Throws `SignalContractError` for malformed data or timestamps outside the
 * chunk (beyond the ±2 s tolerance every range in the pipeline uses).
 */
export function summariseChunkObservations(
  raw: ChunkObservations,
  window: ChunkWindow,
): ChunkSignalSummary {
  const parsed = ChunkObservationsSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new SignalContractError(raw.chunkId ?? "(unknown)", issues);
  }
  const observations = parsed.data;

  assertWindow(observations.chunkId, window);
  const durationSec = window.endSec - window.startSec;

  for (const cut of observations.sceneCuts) {
    assertInside(observations.chunkId, cut, window, "scene cut");
  }
  for (const sample of observations.loudness) {
    assertInside(observations.chunkId, sample.atSec, window, "loudness sample");
  }
  for (const bucket of observations.chat ?? []) {
    assertInside(observations.chunkId, bucket.atSec, window, "chat bucket");
  }

  // Duplicate cuts at the same instant are one cut, not two.
  const cutInstants = new Set(
    observations.sceneCuts.map((cut) => cut.toFixed(3)),
  );
  const sceneCount = cutInstants.size;
  const sceneRatePerMin = ratePerMinute(sceneCount, durationSec);
  const visualChange = clamp01(sceneRatePerMin / SCENE_SATURATION_PER_MIN);

  const loudnessValues = observations.loudness.map((sample) => sample.rmsDbfs);
  const p95 = percentile(loudnessValues, 0.95);
  const peak = percentile(loudnessValues, 1);
  const audioEnergy = p95 === null ? 0 : normaliseDbfs(p95);

  const chatMessages = (observations.chat ?? []).reduce(
    (total, bucket) => total + bucket.count,
    0,
  );
  const chatRatePerMin =
    observations.chat === undefined
      ? 0
      : ratePerMinute(chatMessages, durationSec);
  const chatDensity = clamp01(chatRatePerMin / CHAT_SATURATION_PER_MIN);

  return {
    chunkId: observations.chunkId,
    durationSec,
    sceneCount,
    sceneRatePerMin,
    rmsPeakDbfs: peak,
    audioEnergy,
    visualChange,
    chatDensity,
    notes: {
      audio: `${formatDbfs(peak)} peak, ${formatDbfs(p95)} p95, energy ${audioEnergy.toFixed(2)}`,
      visual: `${sceneCount} scene cut${sceneCount === 1 ? "" : "s"}, ${sceneRatePerMin.toFixed(1)}/min`,
      chat:
        observations.chat === undefined
          ? null
          : `${chatMessages} messages, ${chatRatePerMin.toFixed(1)}/min`,
    },
  };
}

/**
 * The slice of rank signals that comes from measurement. `transcript` and
 * `modelConfidence` belong to the transcript and the discovery model.
 */
export function evidenceSignals(summary: ChunkSignalSummary): {
  audio: number;
  visual: number;
  chat: number;
} {
  return {
    audio: summary.audioEnergy,
    visual: summary.visualChange,
    chat: summary.chatDensity,
  };
}
