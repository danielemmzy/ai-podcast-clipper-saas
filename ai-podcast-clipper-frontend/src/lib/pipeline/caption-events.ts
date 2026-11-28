/**
 * Captions for one clip, built from the transcript that was already stored.
 *
 * No ASR, no model: `clipWords` selects the words wholly inside the clip and
 * `splitCaptionChunks` groups them into events of at most five words. An empty
 * result means the window has no usable speech, which the render preflight
 * treats as a refusal rather than burning captions-free output.
 */

import { clipWords } from "./transcript.ts";
import type { TimedWord } from "./types.ts";
import { splitCaptionChunks } from "./validate.ts";

export interface CaptionEvent {
  text: string;
  startSec: number;
  endSec: number;
}

export const MAX_CAPTION_WORDS = 5;

export function buildCaptionEvents(
  words: readonly TimedWord[],
  startSec: number,
  endSec: number,
  maxWords = MAX_CAPTION_WORDS,
): CaptionEvent[] {
  const inside = clipWords(words, startSec, endSec);
  return splitCaptionChunks(inside, maxWords).map((chunk) => ({
    text: chunk.text,
    startSec: chunk.startSec,
    endSec: chunk.endSec,
  }));
}
