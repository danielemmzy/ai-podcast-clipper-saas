/**
 * ASS caption generation.
 *
 * Timings come from the persisted transcript (T-018); nothing here re-runs ASR.
 * The renderer's promises are structural, so they are enforced structurally:
 *
 *  - at most five words per event — a sixth word throws instead of being
 *    silently squeezed onto a third line;
 *  - at most two lines, chosen before the file is written;
 *  - every event is clipped to the clip interval, and an event with almost
 *    nothing left inside the clip is dropped rather than flashed for two frames;
 *  - the font is named, never resolved to a substitute. If the named font is
 *    absent at render time, libass emits its default face and the render gate
 *    refuses the output (see `fonts.ts`).
 */

import type { TimedWord } from "./types.ts";
import { splitCaptionChunks } from "./validate.ts";

export const MAX_CAPTION_WORDS = 5;
export const MAX_CAPTION_LINES = 2;
export const CAPTION_FONT = "Anton";

/** Anton is condensed; this is deliberately conservative for a 1080 px frame. */
export const MAX_CHARS_PER_LINE = 20;

/** Below this the event is removed, not clamped into a flash. */
export const MIN_VISIBLE_SEC = 0.12;

export class CaptionLayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaptionLayoutError";
  }
}

export interface CaptionEventInput {
  text: string;
  startSec: number;
  endSec: number;
}

export interface AssEvent {
  /** Relative to the clip start. */
  startSec: number;
  endSec: number;
  lines: string[];
  wordCount: number;
}

export interface AssPlan {
  events: AssEvent[];
  /** Events that fell entirely outside the clip. */
  dropped: number;
  /** Events whose boundaries were pulled in to the clip interval. */
  clamped: number;
}

export interface AssBuildInput {
  captions: readonly CaptionEventInput[];
  clipStartSec: number;
  clipEndSec: number;
  width?: number;
  height?: number;
  fontName?: string;
  /** Bottom margin in script pixels. 360/1920 keeps clear of platform chrome. */
  marginV?: number;
  /** Side margin in script pixels. */
  marginH?: number;
  fontSize?: number;
}

/**
 * Split `text` into at most two balanced lines. Raises rather than allowing a
 * third line, because a third line is off-screen at this font size.
 */
export function wrapCaption(text: string): string[] {
  const words = text.trim().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) {
    throw new CaptionLayoutError("caption text is empty");
  }
  if (words.length > MAX_CAPTION_WORDS) {
    throw new CaptionLayoutError(
      `caption has ${words.length} words; the limit is ${MAX_CAPTION_WORDS} ("${text}")`,
    );
  }

  const joined = words.join(" ");
  if (joined.length <= MAX_CHARS_PER_LINE) return [joined];

  // Balance the break: pick the split closest to the middle that still fits.
  let best: { index: number; cost: number } | null = null;
  for (let index = 1; index < words.length; index += 1) {
    const left = words.slice(0, index).join(" ");
    const right = words.slice(index).join(" ");
    if (left.length > MAX_CHARS_PER_LINE || right.length > MAX_CHARS_PER_LINE) {
      continue;
    }
    const cost = Math.abs(left.length - right.length);
    if (best === null || cost < best.cost) best = { index, cost };
  }

  if (best === null) {
    throw new CaptionLayoutError(
      `caption cannot fit in ${MAX_CAPTION_LINES} lines of ${MAX_CHARS_PER_LINE} characters ("${text}")`,
    );
  }

  const lines = [
    words.slice(0, best.index).join(" "),
    words.slice(best.index).join(" "),
  ];
  if (lines.length > MAX_CAPTION_LINES) {
    throw new CaptionLayoutError("caption exceeded the line limit");
  }
  return lines;
}

/** `H:MM:SS.cc` — ASS uses centiseconds and does not zero-pad the hour. */
export function formatAssTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new CaptionLayoutError(`invalid ASS timestamp: ${seconds}`);
  }
  const totalCs = Math.round(seconds * 100);
  const cs = totalCs % 100;
  const totalSeconds = (totalCs - cs) / 100;
  const s = totalSeconds % 60;
  const totalMinutes = (totalSeconds - s) / 60;
  const m = totalMinutes % 60;
  const h = (totalMinutes - m) / 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

/** Literal braces would open an override block; newlines would break the row. */
export function escapeAssText(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}")
    .replace(/\s+/g, " ")
    .trim();
}

export function planCaptionEvents(input: {
  captions: readonly CaptionEventInput[];
  clipStartSec: number;
  clipEndSec: number;
}): AssPlan {
  const { captions, clipStartSec, clipEndSec } = input;

  if (!Number.isFinite(clipStartSec) || clipStartSec < 0) {
    throw new CaptionLayoutError(`clipStartSec must be >= 0, got ${clipStartSec}`);
  }
  if (!Number.isFinite(clipEndSec) || clipEndSec <= clipStartSec) {
    throw new CaptionLayoutError(
      `clipEndSec must be greater than clipStartSec, got ${clipStartSec} -> ${clipEndSec}`,
    );
  }

  const events: AssEvent[] = [];
  let dropped = 0;
  let clamped = 0;

  for (const caption of captions) {
    const start = Math.max(caption.startSec, clipStartSec);
    const end = Math.min(caption.endSec, clipEndSec);

    if (end <= clipStartSec || start >= clipEndSec) {
      dropped += 1;
      continue;
    }
    if (start !== caption.startSec || end !== caption.endSec) clamped += 1;
    if (end - start < MIN_VISIBLE_SEC) {
      dropped += 1;
      continue;
    }

    const lines = wrapCaption(escapeAssText(caption.text));
    events.push({
      startSec: round3(start - clipStartSec),
      endSec: round3(end - clipStartSec),
      lines,
      wordCount: caption.text.trim().split(/\s+/).filter(Boolean).length,
    });
  }

  events.sort((a, b) => a.startSec - b.startSec);

  for (let i = 1; i < events.length; i += 1) {
    const previous = events[i - 1]!;
    const current = events[i]!;
    if (current.startSec < previous.startSec) {
      throw new CaptionLayoutError("caption events are not monotonic after sorting");
    }
  }

  return { events, dropped, clamped };
}

export function buildAssDocument(input: AssBuildInput): string {
  const width = input.width ?? 1080;
  const height = input.height ?? 1920;
  const fontName = input.fontName ?? CAPTION_FONT;
  const marginV = input.marginV ?? 360;
  const marginH = input.marginH ?? 90;
  const fontSize = input.fontSize ?? 90;

  if (!Number.isInteger(width) || width <= 0) {
    throw new CaptionLayoutError(`width must be a positive integer, got ${width}`);
  }
  if (!Number.isInteger(height) || height <= 0) {
    throw new CaptionLayoutError(`height must be a positive integer, got ${height}`);
  }
  if (fontName.trim() === "") {
    throw new CaptionLayoutError("font name is empty");
  }

  const plan = planCaptionEvents(input);

  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "YCbCr Matrix: TV.709",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Caption,${fontName},${fontSize},&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,1,0,1,5,2,2,${marginH},${marginH},${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  const rows = plan.events.map((event) => {
    const text = event.lines.join("\\N");
    return `Dialogue: 0,${formatAssTime(event.startSec)},${formatAssTime(event.endSec)},Caption,,0,0,0,,${text}`;
  });

  return `${[...header, ...rows].join("\n")}\n`;
}

/**
 * Convenience for the render path: group persisted word timings into caption
 * lines, then serialise. Reuses the same five-word splitter as validation, so
 * the review screen and the burn cannot disagree about a caption's text.
 */
export function buildAssFromWords(input: {
  words: readonly TimedWord[];
  clipStartSec: number;
  clipEndSec: number;
  width?: number;
  height?: number;
  fontName?: string;
}): string {
  const captions = splitCaptionChunks(input.words, MAX_CAPTION_WORDS);
  return buildAssDocument({
    captions,
    clipStartSec: input.clipStartSec,
    clipEndSec: input.clipEndSec,
    width: input.width,
    height: input.height,
    fontName: input.fontName,
  });
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}
