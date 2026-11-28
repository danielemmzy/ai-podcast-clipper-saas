import test from "node:test";
import assert from "node:assert/strict";

import { buildCaptionEvents } from "../../src/lib/pipeline/caption-events.ts";
import type { TimedWord } from "../../src/lib/pipeline/types.ts";

function word(text: string, start: number, end: number): TimedWord {
  return { word: text, start, end };
}

const WORDS: TimedWord[] = [
  word("before", 99.0, 99.5),
  word("we", 100.0, 100.4),
  word("shipped", 100.4, 101.0),
  word("the", 101.0, 101.2),
  word("thing", 101.2, 101.8),
  word("and", 101.8, 102.0),
  word("it", 102.0, 102.2),
  word("worked", 102.2, 102.8),
  word("after", 130.2, 130.8),
];

test("captions are grouped into at most five words with global times", () => {
  const events = buildCaptionEvents(WORDS, 100, 130);

  assert.equal(events.length, 2);
  assert.deepEqual(events[0], {
    text: "we shipped the thing and",
    startSec: 100,
    endSec: 102,
  });
  assert.deepEqual(events[1], {
    text: "it worked",
    startSec: 102,
    endSec: 102.8,
  });
});

test("words straddling the clip boundaries are excluded", () => {
  const events = buildCaptionEvents(WORDS, 100, 130);
  const text = events.map((event) => event.text).join(" ");

  assert.doesNotMatch(text, /before/);
  assert.doesNotMatch(text, /after/);
});

test("a window with no wholly-inside speech produces no captions", () => {
  assert.deepEqual(buildCaptionEvents(WORDS, 120, 125), []);
});

test("the word ceiling is a parameter, never unbounded", () => {
  const events = buildCaptionEvents(WORDS, 100, 130, 2);
  assert.deepEqual(
    events.map((event) => event.text),
    ["we shipped", "the thing", "and it", "worked"],
  );
});
