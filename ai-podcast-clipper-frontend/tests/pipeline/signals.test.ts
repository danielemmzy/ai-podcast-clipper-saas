import test from "node:test";
import assert from "node:assert/strict";

import {
  AUDIO_FLOOR_DBFS,
  CHAT_SATURATION_PER_MIN,
  SCENE_SATURATION_PER_MIN,
  SignalContractError,
  evidenceSignals,
  normaliseDbfs,
  percentile,
  summariseChunkObservations,
} from "../../src/lib/pipeline/signals.ts";
import type { ChunkObservations } from "../../src/lib/contracts.ts";

const WINDOW = { startSec: 600, endSec: 1_200 };

function observations(
  overrides: Partial<ChunkObservations> = {},
): ChunkObservations {
  return {
    chunkId: "chunk-1",
    sceneCuts: [],
    loudness: [],
    ...overrides,
  };
}

/* ----------------------------------------------------------------- maths */

test("percentile is nearest-rank and deterministic", () => {
  assert.equal(percentile([], 0.95), null);
  assert.equal(percentile([5], 0.95), 5);
  assert.equal(percentile([1, 2, 3, 4, 5], 0), 1);
  assert.equal(percentile([1, 2, 3, 4, 5], 1), 5);
  assert.equal(percentile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(percentile([5, 1, 3, 2, 4], 0.95), 5);
  assert.throws(() => percentile([1, 2], 1.1), RangeError);
});

test("dBFS maps linearly from the silence floor to full scale", () => {
  assert.equal(normaliseDbfs(AUDIO_FLOOR_DBFS), 0);
  assert.equal(normaliseDbfs(-90), 0);
  assert.equal(normaliseDbfs(-30), 0.5);
  assert.equal(normaliseDbfs(0), 1);
  assert.equal(normaliseDbfs(3), 1);
  assert.equal(normaliseDbfs(Number.NaN), 0);
});

/* --------------------------------------------------------------- summary */

test("an empty chunk is all zeros, not a missing value", () => {
  const summary = summariseChunkObservations(observations(), WINDOW);

  assert.equal(summary.chunkId, "chunk-1");
  assert.equal(summary.durationSec, 600);
  assert.equal(summary.sceneCount, 0);
  assert.equal(summary.sceneRatePerMin, 0);
  assert.equal(summary.rmsPeakDbfs, null);
  assert.equal(summary.audioEnergy, 0);
  assert.equal(summary.visualChange, 0);
  assert.equal(summary.chatDensity, 0);
  assert.equal(summary.notes.chat, null);
});

test("one loud spike does not lift the chunk's energy", () => {
  const quiet = Array.from({ length: 20 }, (_, index) => ({
    atSec: 610 + index,
    rmsDbfs: -60,
  }));
  const summary = summariseChunkObservations(
    observations({
      loudness: [...quiet, { atSec: 699, rmsDbfs: -3 }],
    }),
    WINDOW,
  );

  assert.equal(summary.rmsPeakDbfs, -3, "the peak is still recorded");
  assert.equal(summary.audioEnergy, 0, "but p95 stays silent");
});

test("sustained loudness raises energy", () => {
  const loud = Array.from({ length: 20 }, (_, index) => ({
    atSec: 610 + index,
    rmsDbfs: -30,
  }));
  const summary = summariseChunkObservations(
    observations({ loudness: loud }),
    WINDOW,
  );

  assert.equal(summary.rmsPeakDbfs, -30);
  assert.equal(summary.audioEnergy, 0.5);
});

test("scene cuts become a saturated per-minute rate, duplicates count once", () => {
  const half = Array.from({ length: 6 }, (_, index) => 600 + index * 10);
  const summary = summariseChunkObservations(
    observations({ sceneCuts: half }),
    WINDOW,
  );
  assert.equal(summary.sceneCount, 6);
  assert.equal(summary.sceneRatePerMin, 0.6);
  assert.equal(summary.visualChange, 0.6 / SCENE_SATURATION_PER_MIN);

  const saturated = Array.from(
    { length: SCENE_SATURATION_PER_MIN },
    (_, index) => 600 + index,
  );
  assert.equal(
    summariseChunkObservations(observations({ sceneCuts: saturated }), {
      startSec: 600,
      endSec: 660,
    }).visualChange,
    1,
  );

  const duplicate = summariseChunkObservations(
    observations({ sceneCuts: [610, 610, 610] }),
    WINDOW,
  );
  assert.equal(duplicate.sceneCount, 1, "the same instant is one cut");

  const distinct = summariseChunkObservations(
    observations({ sceneCuts: [610, 610, 610.001] }),
    WINDOW,
  );
  assert.equal(distinct.sceneCount, 2, "a later instant is a second cut");
});

test("chat density saturates and is zero when chat is absent", () => {
  const absent = summariseChunkObservations(observations(), WINDOW);
  assert.equal(absent.chatDensity, 0);
  assert.equal(absent.notes.chat, null);

  const dense = summariseChunkObservations(
    observations({
      chat: [{ atSec: 600, count: CHAT_SATURATION_PER_MIN }],
    }),
    { startSec: 600, endSec: 660 },
  );
  assert.equal(dense.chatDensity, 1);

  const half = summariseChunkObservations(
    observations({ chat: [{ atSec: 600, count: 30 }] }),
    { startSec: 600, endSec: 660 },
  );
  assert.equal(half.chatDensity, 0.5);
});

/* ------------------------------------------------------------ contract */

test("a timestamp outside the chunk is refused, not silently dropped", () => {
  assert.throws(
    () =>
      summariseChunkObservations(
        observations({ sceneCuts: [WINDOW.endSec + 3] }),
        WINDOW,
      ),
    SignalContractError,
  );
  assert.throws(
    () =>
      summariseChunkObservations(
        observations({
          loudness: [{ atSec: WINDOW.startSec - 3, rmsDbfs: -20 }],
        }),
        WINDOW,
      ),
    SignalContractError,
  );
  assert.throws(
    () =>
      summariseChunkObservations(
        observations({ chat: [{ atSec: WINDOW.endSec + 5, count: 1 }] }),
        WINDOW,
      ),
    SignalContractError,
  );
});

test("a timestamp within the two-second tolerance is accepted", () => {
  assert.doesNotThrow(() =>
    summariseChunkObservations(
      observations({ sceneCuts: [WINDOW.endSec + 1.5] }),
      WINDOW,
    ),
  );
});

test("schema violations and invalid windows are contract errors", () => {
  assert.throws(
    () =>
      summariseChunkObservations(
        observations({
          loudness: [{ atSec: 610, rmsDbfs: 3 }],
        }),
        WINDOW,
      ),
    SignalContractError,
  );
  assert.throws(
    () =>
      summariseChunkObservations(observations(), {
        startSec: 600,
        endSec: 600,
      }),
    SignalContractError,
  );
  assert.throws(
    () =>
      summariseChunkObservations(observations(), {
        startSec: -1,
        endSec: 600,
      }),
    SignalContractError,
  );
});

test("the same observations in a different order produce the same summary", () => {
  const raw = observations({
    sceneCuts: [700, 610, 650],
    loudness: [
      { atSec: 620, rmsDbfs: -20 },
      { atSec: 610, rmsDbfs: -40 },
      { atSec: 630, rmsDbfs: -10 },
    ],
    chat: [
      { atSec: 640, count: 5 },
      { atSec: 620, count: 3 },
    ],
  });
  const shuffled = {
    ...raw,
    sceneCuts: [...raw.sceneCuts].reverse(),
    loudness: [...raw.loudness].reverse(),
    chat: [...(raw.chat ?? [])].reverse(),
  };

  assert.deepEqual(
    summariseChunkObservations(raw, WINDOW),
    summariseChunkObservations(shuffled, WINDOW),
  );
});

test("evidence signals expose only the measured dimensions", () => {
  const summary = summariseChunkObservations(
    observations({
      sceneCuts: [610, 620],
      loudness: [{ atSec: 615, rmsDbfs: -30 }],
      chat: [{ atSec: 615, count: 10 }],
    }),
    WINDOW,
  );

  assert.deepEqual(evidenceSignals(summary), {
    audio: 0.5,
    visual: summary.visualChange,
    chat: summary.chatDensity,
  });
});
