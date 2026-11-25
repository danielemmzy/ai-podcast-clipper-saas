import test from "node:test";
import assert from "node:assert/strict";

import {
  CAPTION_FONT,
  CaptionLayoutError,
  MAX_CAPTION_WORDS,
  buildAssDocument,
  buildAssFromWords,
  escapeAssText,
  formatAssTime,
  planCaptionEvents,
  wrapCaption,
} from "../../src/lib/pipeline/ass.ts";
import type { TimedWord } from "../../src/lib/pipeline/types.ts";

function dialogueLines(document: string): string[] {
  return document
    .split("\n")
    .filter((line) => line.startsWith("Dialogue:"));
}

function dialogueText(line: string): string {
  // Text is the tenth comma-separated field; commas inside it are legal.
  return line.split(",").slice(9).join(",");
}

test("an event with a sixth word is refused, not squeezed onto a third line", () => {
  assert.throws(
    () => wrapCaption("one two three four five six"),
    (error: unknown) =>
      error instanceof CaptionLayoutError && /limit is 5/.test(error.message),
  );
});

test("five words still fit on one line", () => {
  assert.deepEqual(wrapCaption("this is a short hook"), ["this is a short hook"]);
});

test("a long five-word line breaks into two balanced lines", () => {
  const lines = wrapCaption("everything you know is wrong");
  assert.equal(lines.length, 2);
  assert.equal(lines.join(" "), "everything you know is wrong");
  assert.ok(lines.every((line) => line.length <= 20));
});

test("a caption that cannot fit two lines raises instead of overflowing", () => {
  assert.throws(
    () => wrapCaption("antidisestablishmentarianism pneumonoultramicroscopicsilicovolcanoconiosis"),
    CaptionLayoutError,
  );
});

test("ASS timestamps are centisecond, zero-padded, and do not pad the hour", () => {
  assert.equal(formatAssTime(0), "0:00:00.00");
  assert.equal(formatAssTime(65.5), "0:01:05.50");
  assert.equal(formatAssTime(3661.234), "1:01:01.23");
  assert.equal(formatAssTime(0.009), "0:00:00.01");
  assert.throws(() => formatAssTime(-1), CaptionLayoutError);
  assert.throws(() => formatAssTime(Number.POSITIVE_INFINITY), CaptionLayoutError);
});

test("literal braces are escaped and newlines collapse", () => {
  assert.equal(escapeAssText("a {b} c\nd"), "a \\{b\\} c d");
});

test("events are converted to clip-relative timings", () => {
  const plan = planCaptionEvents({
    captions: [
      { text: "one two", startSec: 100, endSec: 101.5 },
      { text: "three four", startSec: 101.5, endSec: 103 },
    ],
    clipStartSec: 100,
    clipEndSec: 130,
  });

  assert.equal(plan.events.length, 2);
  assert.equal(plan.events[0]!.startSec, 0);
  assert.equal(plan.events[0]!.endSec, 1.5);
  assert.equal(plan.events[1]!.startSec, 1.5);
  assert.equal(plan.dropped, 0);
  assert.equal(plan.clamped, 0);
});

test("a caption never extends past the clip: it is clamped to the interval", () => {
  const plan = planCaptionEvents({
    captions: [{ text: "spills over", startSec: 28, endSec: 31 }],
    clipStartSec: 0,
    clipEndSec: 30,
  });

  assert.equal(plan.clamped, 1);
  assert.equal(plan.events[0]!.endSec, 30);
  for (const event of plan.events) {
    assert.ok(event.startSec >= 0);
    assert.ok(event.endSec <= 30);
    assert.ok(event.endSec > event.startSec);
  }
});

test("a caption entirely outside the clip is dropped", () => {
  const plan = planCaptionEvents({
    captions: [
      { text: "before", startSec: 1, endSec: 2 },
      { text: "after", startSec: 40, endSec: 41 },
    ],
    clipStartSec: 10,
    clipEndSec: 30,
  });

  assert.equal(plan.events.length, 0);
  assert.equal(plan.dropped, 2);
});

test("a caption with almost nothing left inside the clip is dropped, not flashed", () => {
  const plan = planCaptionEvents({
    captions: [{ text: "barely", startSec: 29.95, endSec: 30.5 }],
    clipStartSec: 0,
    clipEndSec: 30,
  });

  assert.equal(plan.events.length, 0);
  assert.equal(plan.dropped, 1);
});

test("events are sorted and monotonic", () => {
  const plan = planCaptionEvents({
    captions: [
      { text: "second", startSec: 5, endSec: 6 },
      { text: "first", startSec: 1, endSec: 2 },
    ],
    clipStartSec: 0,
    clipEndSec: 10,
  });

  assert.deepEqual(plan.events.map((event) => event.startSec), [1, 5]);
  for (let i = 1; i < plan.events.length; i += 1) {
    assert.ok(plan.events[i]!.startSec >= plan.events[i - 1]!.startSec);
  }
});

test("the document names Anton, portrait resolution, and bottom-centre alignment", () => {
  const document = buildAssDocument({
    captions: [{ text: "hello world", startSec: 0, endSec: 1 }],
    clipStartSec: 0,
    clipEndSec: 10,
  });

  assert.match(document, /^\[Script Info\]/);
  assert.match(document, /PlayResX: 1080/);
  assert.match(document, /PlayResY: 1920/);
  assert.match(document, /ScriptType: v4\.00\+/);
  assert.ok(document.includes(`Style: Caption,${CAPTION_FONT},`));
  // Alignment 2 is bottom-centre; MarginV 360 keeps clear of platform chrome.
  assert.match(document, /,1,5,2,2,90,90,360,1/);
});

test("every Dialogue row carries at most five words and at most two lines", () => {
  const document = buildAssDocument({
    captions: [
      { text: "one two three four five", startSec: 0, endSec: 1 },
      { text: "everything you know is wrong", startSec: 1, endSec: 2 },
    ],
    clipStartSec: 0,
    clipEndSec: 10,
  });

  const rows = dialogueLines(document);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const text = dialogueText(row);
    assert.ok(text.split(/\s+/).filter(Boolean).length <= MAX_CAPTION_WORDS);
    assert.ok(text.split("\\N").length <= 2);
  }
});

test("an empty caption list is a valid document with no Dialogue rows", () => {
  const document = buildAssDocument({
    captions: [],
    clipStartSec: 0,
    clipEndSec: 10,
  });
  assert.equal(dialogueLines(document).length, 0);
  assert.match(document, /\[Events\]/);
});

test("a document built from word timings reuses the five-word splitter", () => {
  const words: TimedWord[] = Array.from({ length: 12 }, (_, index) => ({
    word: `w${index}`,
    start: index * 0.5,
    end: index * 0.5 + 0.4,
  }));

  const document = buildAssFromWords({
    words,
    clipStartSec: 0,
    clipEndSec: 10,
  });
  const rows = dialogueLines(document);

  assert.equal(rows.length, 3, "12 words at five per line is 5 + 5 + 2");
  for (const row of rows) {
    assert.ok(dialogueText(row).split(/\s+/).filter(Boolean).length <= 5);
  }
});

test("an invalid clip interval is refused before any file is written", () => {
  assert.throws(
    () => planCaptionEvents({ captions: [], clipStartSec: 10, clipEndSec: 10 }),
    CaptionLayoutError,
  );
  assert.throws(
    () => buildAssDocument({ captions: [], clipStartSec: -1, clipEndSec: 5 }),
    CaptionLayoutError,
  );
  assert.throws(
    () => buildAssDocument({ captions: [], clipStartSec: 0, clipEndSec: 5, width: 0 }),
    CaptionLayoutError,
  );
});
