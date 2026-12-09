/**
 * Section and chunk layout.
 *
 * Sections are the user-visible progress unit (1–2 h). Chunks are the unit of
 * work (10 min) with a deliberate overlap on each side so a sentence, joke or
 * play that straddles a boundary is never cut in half.
 *
 * Every value produced here is a GLOBAL timestamp measured from the start of
 * the original source. Chunk-local times exist only inside the worker.
 */

export interface LayoutConfig {
  durationSec: number;
  /** User-visible section length. Normalised to a whole number of chunks. */
  sectionSec?: number;
  /** Internal work unit. */
  chunkSec?: number;
  /** Overlap added to each side of a chunk, except at the source edges. */
  overlapSec?: number;
}

export interface SectionRange {
  index: number;
  startSec: number;
  endSec: number;
}

export interface ChunkRange {
  index: number;
  sectionIndex: number;
  startSec: number;
  endSec: number;
  /** True when 0 < startSec, i.e. this chunk reaches back into its neighbour. */
  hasLeadingOverlap: boolean;
  /** True when endSec < duration, i.e. this chunk reaches forward. */
  hasTrailingOverlap: boolean;
}

export interface Layout {
  durationSec: number;
  sectionSec: number;
  chunkSec: number;
  overlapSec: number;
  sections: SectionRange[];
  chunks: ChunkRange[];
}

/**
 * 2 h sections and 10 min chunks, so a 7 h source is exactly four sections and
 * 42 chunks. Matches the example agreed during requirements.
 */
export const DEFAULT_LAYOUT = {
  sectionSec: 7_200,
  chunkSec: 600,
  overlapSec: 30,
} as const;

/**
 * The product ceiling: seven hours. Longer than this is not laid out at all.
 *
 * The check is separate from `buildLayout` because it has to run *before* a
 * Source row or any spend exists — at URL intake and at upload confirmation —
 * and `buildLayout` is also used for the 60 s evidence fixture.
 */
export const MAX_SOURCE_DURATION_SEC = 7 * 3_600;

/**
 * Why this duration cannot be processed, or null when it is acceptable.
 *
 * A missing duration is a refusal too: a source nobody can measure cannot be
 * cut into chunks, and discovering that after the first dispatch wastes an
 * attempt and a GPU reservation.
 */
export function sourceDurationProblem(
  durationSec: number | null | undefined,
): string | null {
  if (durationSec === null || durationSec === undefined) {
    return "The source has no measured duration, so it cannot be split into chunks.";
  }
  if (!Number.isFinite(durationSec)) {
    return "The source duration is not a finite number, so it cannot be split into chunks.";
  }
  if (durationSec <= 0) {
    return "The source has zero duration, so there is nothing to process.";
  }
  if (durationSec > MAX_SOURCE_DURATION_SEC) {
    return (
      `This source is ${formatClock(durationSec)} long; the limit is ` +
      `${formatClock(MAX_SOURCE_DURATION_SEC)} (7 hours) per source.`
    );
  }
  return null;
}

function assertFinitePositive(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite number > 0, got ${value}`);
  }
}

function assertFiniteNonNegative(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(
      `${name} must be a finite number >= 0, got ${value}`,
    );
  }
}

/**
 * Sections must align to chunk boundaries; otherwise a chunk straddles two
 * sections and belongs to neither cleanly. Round to the nearest whole chunk.
 */
export function normaliseSectionSec(
  sectionSec: number,
  chunkSec: number,
): number {
  const blockCount = Math.max(1, Math.round(sectionSec / chunkSec));
  return blockCount * chunkSec;
}

export function buildLayout(config: LayoutConfig): Layout {
  const { durationSec } = config;
  const chunkSec = config.chunkSec ?? DEFAULT_LAYOUT.chunkSec;
  const overlapSec = config.overlapSec ?? DEFAULT_LAYOUT.overlapSec;
  const rawSectionSec = config.sectionSec ?? DEFAULT_LAYOUT.sectionSec;

  assertFinitePositive("durationSec", durationSec);
  assertFinitePositive("chunkSec", chunkSec);
  assertFiniteNonNegative("overlapSec", overlapSec);
  assertFinitePositive("sectionSec", rawSectionSec);

  if (overlapSec * 2 >= chunkSec) {
    throw new RangeError(
      `overlapSec (${overlapSec}) must be less than half of chunkSec (${chunkSec}); ` +
        "otherwise neighbouring chunks effectively become duplicates",
    );
  }

  const sectionSec = normaliseSectionSec(rawSectionSec, chunkSec);

  const sectionCount = Math.ceil(durationSec / sectionSec);
  const sections: SectionRange[] = [];
  for (let i = 0; i < sectionCount; i += 1) {
    sections.push({
      index: i,
      startSec: i * sectionSec,
      endSec: Math.min((i + 1) * sectionSec, durationSec),
    });
  }

  const chunkCount = Math.ceil(durationSec / chunkSec);
  const lastSectionIndex = Math.max(0, sectionCount - 1);
  const chunks: ChunkRange[] = [];
  for (let i = 0; i < chunkCount; i += 1) {
    const nominalStart = i * chunkSec;
    const nominalEnd = Math.min((i + 1) * chunkSec, durationSec);
    const startSec = Math.max(0, nominalStart - overlapSec);
    const endSec = Math.min(durationSec, nominalEnd + overlapSec);

    chunks.push({
      index: i,
      // A chunk belongs to the section containing its *nominal* start. Because
      // sectionSec is a multiple of chunkSec this is never ambiguous.
      sectionIndex: Math.min(lastSectionIndex, Math.floor(nominalStart / sectionSec)),
      startSec,
      endSec,
      hasLeadingOverlap: startSec < nominalStart,
      hasTrailingOverlap: endSec > nominalEnd,
    });
  }

  return {
    durationSec,
    sectionSec,
    chunkSec,
    overlapSec,
    sections,
    chunks,
  };
}

/** Convert a global timestamp into an offset inside one chunk. */
export function toChunkLocal(chunk: ChunkRange, globalSec: number): number {
  if (globalSec < chunk.startSec || globalSec > chunk.endSec) {
    throw new RangeError(
      `timestamp ${globalSec} is outside chunk ${chunk.index} [${chunk.startSec}, ${chunk.endSec}]`,
    );
  }
  return globalSec - chunk.startSec;
}

/** Convert a chunk-local offset back into a global timestamp. */
export function toGlobal(chunk: ChunkRange, localSec: number): number {
  if (localSec < 0 || localSec > chunk.endSec - chunk.startSec) {
    throw new RangeError(
      `local offset ${localSec} is outside chunk ${chunk.index} (length ${chunk.endSec - chunk.startSec})`,
    );
  }
  return chunk.startSec + localSec;
}

/**
 * Human-readable section label for the progress table, e.g. "1:00:00–2:00:00".
 * Takes only the two fields it needs, so callers can pass a plain range.
 */
export function formatRangeLabel(
  range: Pick<SectionRange, "startSec" | "endSec">,
): string {
  return `${formatClock(range.startSec)}–${formatClock(range.endSec)}`;
}

export function formatClock(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const hours = Math.floor(safe / 3_600);
  const minutes = Math.floor((safe % 3_600) / 60);
  const seconds = safe % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${minutes}:${ss}`;
}
