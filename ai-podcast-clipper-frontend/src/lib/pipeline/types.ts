/**
 * Shared vocabulary for the chunking pipeline.
 *
 * Kept dependency-free and free of `~/` aliases so these modules can be
 * imported directly by Node's native test runner (see tests/), as well as by
 * Next.js server code.
 */

/** A half-open-ish time window on the original source, in seconds. */
export interface SourceRange {
  startSec: number;
  endSec: number;
}

/** One recognised word with global timestamps from the source. */
export interface TimedWord {
  start: number;
  end: number;
  word: string;
}
