/**
 * Chat replay -> observation buckets (T-013).
 *
 * These pin the two properties the rest of the pipeline relies on: buckets are
 * aligned to the *source*, not the chunk, and no bucket can ever land outside
 * the chunk window (the worker and `signals.ts` both reject that).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ChunkObservationsSchema } from "../../src/lib/contracts.ts";
import {
  CHAT_BUCKET_SEC,
  buildChatBuckets,
  chatEvidenceKey,
  hasChatEvidence,
  serializeChatEvidence,
  withChatEvidence,
} from "../../src/lib/pipeline/chat-evidence.ts";

const WINDOW = { startSec: 600, endSec: 1200 };

function observations() {
  return {
    chunkId: "chunk-2",
    sceneCuts: [700],
    loudness: [{ atSec: 700, rmsDbfs: -12 }],
  };
}

describe("buildChatBuckets", () => {
  it("uses a five second bucket by default", () => {
    assert.equal(CHAT_BUCKET_SEC, 5);
  });

  it("counts messages into their bucket and keeps only non-empty buckets", () => {
    const buckets = buildChatBuckets([601, 602, 604.9, 611], WINDOW);
    assert.deepEqual(
      buckets.map((bucket) => [bucket.atSec, bucket.count]),
      [
        [600, 3],
        [610, 1],
      ],
    );
  });

  it("aligns buckets to the source, so a shifted window produces shifted instants", () => {
    // 607 lands in the 605 bucket regardless of where the chunk starts.
    const buckets = buildChatBuckets([607], { startSec: 605, endSec: 700 });
    assert.equal(buckets[0]?.atSec, 605);
  });

  it("clamps a partial head bucket to the window start instead of dropping it", () => {
    // 603 aligns to 600, which is before a window starting at 602.
    const buckets = buildChatBuckets([603], { startSec: 602, endSec: 700 });
    assert.equal(buckets[0]?.atSec, 602);
  });

  it("ignores offsets outside the half-open window", () => {
    const buckets = buildChatBuckets([0, 599.9, 600, 1199.99, 1200], WINDOW);
    const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
    assert.equal(total, 2);
    assert.ok(buckets.every((b) => b.atSec >= WINDOW.startSec));
    assert.ok(buckets.every((b) => b.atSec < WINDOW.endSec));
  });

  it("drops non-finite and negative offsets rather than emitting NaN", () => {
    const buckets = buildChatBuckets(
      [Number.NaN, Number.POSITIVE_INFINITY, -5, 601],
      WINDOW,
    );
    assert.deepEqual(buckets, [{ atSec: 600, count: 1 }]);
  });

  it("returns an empty array for a silent VOD", () => {
    assert.deepEqual(buildChatBuckets([], WINDOW), []);
  });

  it("is deterministic and sorted", () => {
    const input = [611, 601, 603, 606];
    const first = buildChatBuckets(input, WINDOW);
    const second = buildChatBuckets([...input].reverse(), WINDOW);
    assert.deepEqual(first, second);
    assert.deepEqual(
      first.map((b) => b.atSec),
      [...first.map((b) => b.atSec)].sort((a, b) => a - b),
    );
  });

  it("refuses an inverted or empty window", () => {
    assert.throws(() => buildChatBuckets([1], { startSec: 100, endSec: 100 }));
    assert.throws(() => buildChatBuckets([1], { startSec: 100, endSec: 50 }));
    assert.throws(() => buildChatBuckets([1], { startSec: -1, endSec: 50 }));
  });

  it("produces buckets that satisfy the shared observation schema", () => {
    const merged = withChatEvidence(
      ChunkObservationsSchema.parse(observations()),
      buildChatBuckets([601, 603, 611], WINDOW),
    );
    assert.equal(ChunkObservationsSchema.safeParse(merged).success, true);
  });
});

describe("withChatEvidence", () => {
  it("attaches the fetched series", () => {
    const merged = withChatEvidence(observations(), [{ atSec: 600, count: 2 }]);
    assert.deepEqual(merged.chat, [{ atSec: 600, count: 2 }]);
    assert.equal(hasChatEvidence(merged), true);
  });

  it("replaces rather than sums, so re-running cannot double a count", () => {
    const once = withChatEvidence(observations(), [{ atSec: 600, count: 2 }]);
    const twice = withChatEvidence(once, [{ atSec: 600, count: 2 }]);
    assert.deepEqual(twice.chat, [{ atSec: 600, count: 2 }]);
  });

  it("removes the field for a silent replay", () => {
    const withChat = withChatEvidence(observations(), [{ atSec: 600, count: 1 }]);
    const cleared = withChatEvidence(withChat, []);
    assert.equal("chat" in cleared, false);
    assert.equal(hasChatEvidence(cleared), false);
    // Audio and visual evidence is never touched.
    assert.deepEqual(cleared.sceneCuts, [700]);
  });

  it("does not mutate the input object", () => {
    const base = observations();
    withChatEvidence(base, [{ atSec: 600, count: 1 }]);
    assert.equal("chat" in base, false);
  });
});

describe("chatEvidenceKey / serializeChatEvidence", () => {
  it("stores under the chunks prefix the retention policy already allows", () => {
    assert.equal(chatEvidenceKey("chunk-2"), "chunks/chunk-2/chat.json");
    assert.throws(() => chatEvidenceKey("   "));
  });

  it("serialises deterministically with the window and bucket width", () => {
    const body = serializeChatEvidence({
      chunkId: "chunk-2",
      sourceId: "source-1",
      window: WINDOW,
      buckets: [{ atSec: 600, count: 3 }],
    });
    const parsed = JSON.parse(body) as {
      chunkId: string;
      startSec: number;
      endSec: number;
      bucketSec: number;
      chat: unknown[];
    };
    assert.equal(parsed.chunkId, "chunk-2");
    assert.equal(parsed.startSec, 600);
    assert.equal(parsed.endSec, 1200);
    assert.equal(parsed.bucketSec, CHAT_BUCKET_SEC);
    assert.deepEqual(parsed.chat, [{ atSec: 600, count: 3 }]);
    assert.equal(
      body,
      serializeChatEvidence({
        chunkId: "chunk-2",
        sourceId: "source-1",
        window: WINDOW,
        buckets: [{ atSec: 600, count: 3 }],
      }),
    );
  });
});
