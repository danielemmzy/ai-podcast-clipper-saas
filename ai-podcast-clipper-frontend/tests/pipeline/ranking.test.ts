import test from "node:test";
import assert from "node:assert/strict";

import {
  briefMatchScore,
  capPerChunk,
  DEFAULT_WEIGHTS,
  normaliseWeights,
  rankAndSelect,
  scoreCandidate,
} from "../../src/lib/pipeline/ranking.ts";
import type { RankSignals } from "../../src/lib/pipeline/ranking.ts";

function signals(overrides: Partial<RankSignals> = {}): RankSignals {
  return {
    transcript: 0.5,
    audio: 0.5,
    visual: 0.5,
    chat: 0.5,
    modelConfidence: 0.5,
    briefMatch: 0,
    ...overrides,
  };
}

test("default weights sum to one", () => {
  const total = Object.values(DEFAULT_WEIGHTS).reduce((sum, w) => sum + w, 0);
  assert.ok(Math.abs(total - 1) < 1e-9);
});

test("scores are clamped into 0..1 even for out-of-range signals", () => {
  const clampedHigh = scoreCandidate(signals({ transcript: 5 }));
  const atOne = scoreCandidate(signals({ transcript: 1 }));
  const clampedLow = scoreCandidate(signals({ transcript: -5 }));
  const atZero = scoreCandidate(signals({ transcript: 0 }));
  const notANumber = scoreCandidate(signals({ transcript: Number.NaN }));

  assert.equal(clampedHigh, atOne);
  assert.equal(clampedLow, atZero);
  assert.equal(notANumber, atZero);
  assert.ok(clampedHigh <= 1 && clampedLow >= 0);

  assert.equal(
    scoreCandidate({
      transcript: 1,
      audio: 1,
      visual: 1,
      chat: 1,
      modelConfidence: 1,
      briefMatch: 1,
    }),
    1,
  );
});

test("a stronger candidate outranks a weaker one", () => {
  const ranked = rankAndSelect(
    [
      {
        id: "weak",
        startSec: 0,
        endSec: 30,
        signals: signals({ transcript: 0.1, modelConfidence: 0.1 }),
        text: "nothing much",
      },
      {
        id: "strong",
        startSec: 500,
        endSec: 530,
        signals: signals({ transcript: 0.95, modelConfidence: 0.95 }),
        text: "a huge reveal",
      },
    ],
    { limit: 2, minGapSec: 30 },
  );

  assert.equal(ranked.length, 2);
  assert.equal(ranked[0]?.id, "strong");
  assert.equal(ranked[0]?.rank, 1);
  assert.equal(ranked[1]?.rank, 2);
});

test("the time gap keeps close candidates out until it must relax", () => {
  const candidates = [
    {
      id: "a",
      startSec: 0,
      endSec: 30,
      signals: signals({ transcript: 0.9 }),
      text: "a",
    },
    {
      id: "b",
      startSec: 10,
      endSec: 40,
      signals: signals({ transcript: 0.85 }),
      text: "b",
    },
    {
      id: "c",
      startSec: 400,
      endSec: 430,
      signals: signals({ transcript: 0.5 }),
      text: "c",
    },
  ];

  const two = rankAndSelect(candidates, { limit: 2, minGapSec: 30 });
  assert.deepEqual(
    two.map((entry) => entry.id),
    ["a", "c"],
  );

  const three = rankAndSelect(candidates, { limit: 3, minGapSec: 30 });
  assert.equal(three.length, 3);
  assert.equal(new Set(three.map((entry) => entry.id)).size, 3);
});

test("selection never returns duplicates", () => {
  const ranked = rankAndSelect(
    [
      { id: "x", startSec: 0, endSec: 30, signals: signals(), text: "" },
      { id: "x", startSec: 0, endSec: 30, signals: signals(), text: "" },
    ],
    { limit: 5 },
  );
  assert.equal(ranked.length, 1);
});

test("the brief lifts a matching candidate", () => {
  assert.equal(briefMatchScore("a funny story about a cat", "find funny moments"), 1);
  assert.equal(briefMatchScore("a dry explanation", "find funny moments"), 0);
  assert.equal(briefMatchScore("anything", undefined), 0);
  assert.equal(briefMatchScore("anything", "   "), 0);
});

test("brief matching changes the order", () => {
  const candidates = [
    {
      id: "serious",
      startSec: 0,
      endSec: 30,
      signals: signals({ transcript: 0.6, modelConfidence: 0.6 }),
      text: "a serious policy discussion",
    },
    {
      id: "funny",
      startSec: 400,
      endSec: 430,
      signals: signals({ transcript: 0.55, modelConfidence: 0.6 }),
      text: "a funny story about a disaster",
    },
  ];

  const auto = rankAndSelect(candidates, { limit: 2, minGapSec: 0 });
  assert.equal(auto[0]?.id, "serious");

  const directed = rankAndSelect(candidates, {
    limit: 2,
    minGapSec: 0,
    brief: "find funny moments",
  });
  assert.equal(directed[0]?.id, "funny");
});

test("ranking is deterministic", () => {
  const candidates = [
    { id: "b", startSec: 100, endSec: 130, signals: signals(), text: "b" },
    { id: "a", startSec: 100, endSec: 130, signals: signals(), text: "a" },
  ];
  const first = rankAndSelect(candidates, { limit: 2 });
  const second = rankAndSelect([...candidates].reverse(), { limit: 2 });
  assert.deepEqual(
    first.map((entry) => entry.id),
    second.map((entry) => entry.id),
  );
});

test("weights are normalised rather than required to be pre-normalised", () => {
  const doubled = normaliseWeights({
    transcript: 2,
    audio: 2,
    visual: 2,
    chat: 2,
    modelConfidence: 2,
    briefMatch: 2,
  });
  assert.ok(Math.abs(doubled.transcript - 1 / 6) < 1e-9);

  assert.throws(
    () =>
      normaliseWeights({
        transcript: 0,
        audio: 0,
        visual: 0,
        chat: 0,
        modelConfidence: 0,
        briefMatch: 0,
      }),
    RangeError,
  );
});

test("per-chunk cap keeps the best proposals", () => {
  const capped = capPerChunk(
    [
      { id: "low", score: 0.1, startSec: 0 },
      { id: "high", score: 0.9, startSec: 10 },
      { id: "mid", score: 0.5, startSec: 20 },
    ],
    2,
  );
  assert.deepEqual(
    capped.map((entry) => entry.id),
    ["high", "mid"],
  );
  assert.throws(() => capPerChunk([], 0), RangeError);
});

test("a zero limit returns nothing instead of throwing", () => {
  assert.deepEqual(rankAndSelect([], { limit: 0 }), []);
  assert.throws(() => rankAndSelect([], { limit: -1 }), RangeError);
});
