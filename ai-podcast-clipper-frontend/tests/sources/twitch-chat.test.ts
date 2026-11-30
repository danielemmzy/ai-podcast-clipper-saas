import test from "node:test";
import assert from "node:assert/strict";

import {
  countChatByWindow,
  parseTwitchChatReplay,
} from "../../src/lib/sources/index.ts";

const REPLAY = {
  comments: [
    { content_offset_seconds: 10.5, message: { body: "first" } },
    { content_offset_seconds: 0, message: { body: "at the start" } },
    {
      content_offset_seconds: 3_599.9,
      message: { body: "just before the hour" },
    },
    { content_offset_seconds: 3_600, message: { body: "exactly on the hour" } },
    { content_offset_seconds: "42", message: { body: "wrong type" } },
    { content_offset_seconds: -1, message: { body: "negative" } },
    { content_offset_seconds: Number.NaN, message: { body: "not finite" } },
    null,
    "not a comment",
  ],
};

test("a replay parses from either the documented shape or a bare array", () => {
  assert.deepEqual(parseTwitchChatReplay(REPLAY), [0, 10.5, 3_599.9, 3_600]);
  assert.deepEqual(
    parseTwitchChatReplay(REPLAY.comments),
    [0, 10.5, 3_599.9, 3_600],
  );
});

test("a malformed payload is null, but an empty chat is a silent zero", () => {
  assert.equal(parseTwitchChatReplay(null), null);
  assert.equal(parseTwitchChatReplay("nope"), null);
  assert.equal(parseTwitchChatReplay({}), null);
  assert.equal(parseTwitchChatReplay({ comments: "nope" }), null);
  assert.deepEqual(parseTwitchChatReplay({ comments: [] }), []);
});

test("messages are counted into half-open windows", () => {
  const counts = countChatByWindow(REPLAY, [
    { startSec: 0, endSec: 60 },
    { startSec: 60, endSec: 3_600 },
    { startSec: 3_600, endSec: 7_200 },
  ]);

  // 0 and 10.5 in the first; 3599.9 in the second; 3600 belongs to the third.
  assert.deepEqual(counts, [2, 1, 1]);
});

test("overlapping chunk windows both see the same message", () => {
  const counts = countChatByWindow(
    { comments: [{ content_offset_seconds: 615 }] },
    [
      { startSec: 0, endSec: 630 },
      { startSec: 600, endSec: 1_230 },
    ],
  );
  assert.deepEqual(counts, [1, 1]);
});

test("an unusable replay returns null so chat can be skipped, not fail a chunk", () => {
  assert.equal(
    countChatByWindow({ not: "a replay" }, [{ startSec: 0, endSec: 60 }]),
    null,
  );
});

test("an invalid window is a programming error, not a silent zero", () => {
  assert.throws(
    () => countChatByWindow(REPLAY, [{ startSec: 10, endSec: 10 }]),
    RangeError,
  );
  assert.throws(
    () => countChatByWindow(REPLAY, [{ startSec: -1, endSec: 10 }]),
    RangeError,
  );
  assert.throws(
    () => countChatByWindow(REPLAY, [{ startSec: 0, endSec: Number.NaN }]),
    RangeError,
  );
});
