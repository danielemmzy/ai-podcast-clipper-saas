import test from "node:test";
import assert from "node:assert/strict";

import { planSecondPass } from "../../src/lib/pipeline/second-pass.ts";
import type {
  SecondPassChunk,
  SecondPassEvidenceRow,
  SecondPassInput,
} from "../../src/lib/pipeline/second-pass.ts";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

function chunk(overrides: Partial<SecondPassChunk> = {}): SecondPassChunk {
  return {
    id: "chunk-1",
    index: 0,
    startSec: 0,
    endSec: 600,
    status: "COMPLETED",
    transcriptKey: "chunks/chunk-1/transcript.json",
    transcriptHash: "sha256:abc",
    wordCount: 120,
    verifiedAt: NOW,
    ...overrides,
  };
}

function evidence(
  overrides: Partial<SecondPassEvidenceRow> = {},
): SecondPassEvidenceRow {
  return {
    id: "cand-1",
    chunkId: "chunk-1",
    startSec: 100,
    endSec: 135,
    hook: "A surprising claim",
    title: "The claim",
    description: "Someone makes a claim that changes the conversation.",
    category: "insight",
    status: "PROPOSED",
    scores: {
      transcript: 0.8,
      audio: 0.5,
      visual: 0.4,
      chat: 0.2,
      modelConfidence: 0.7,
      briefMatch: 0,
      total: 0.6,
    },
    evidence: { transcript: "a quoted line" },
    ...overrides,
  };
}

const CONTEXT = {
  durationSec: 1800,
  minClipSec: 20,
  maxClipSec: 45,
  targetClips: 5,
};

function threeChunks(): SecondPassChunk[] {
  return [
    chunk(),
    chunk({ id: "chunk-2", index: 1, startSec: 570, endSec: 1170 }),
    chunk({ id: "chunk-3", index: 2, startSec: 1140, endSec: 1740 }),
  ];
}

function nineProposals(): SecondPassEvidenceRow[] {
  return [
    evidence({ id: "c1-a", chunkId: "chunk-1", startSec: 100, endSec: 135 }),
    evidence({ id: "c1-b", chunkId: "chunk-1", startSec: 200, endSec: 235 }),
    evidence({ id: "c1-c", chunkId: "chunk-1", startSec: 300, endSec: 335 }),
    evidence({ id: "c2-a", chunkId: "chunk-2", startSec: 650, endSec: 685 }),
    evidence({ id: "c2-b", chunkId: "chunk-2", startSec: 750, endSec: 785 }),
    evidence({ id: "c2-c", chunkId: "chunk-2", startSec: 850, endSec: 885 }),
    evidence({ id: "c3-a", chunkId: "chunk-3", startSec: 1200, endSec: 1235 }),
    evidence({ id: "c3-b", chunkId: "chunk-3", startSec: 1300, endSec: 1335 }),
    evidence({ id: "c3-c", chunkId: "chunk-3", startSec: 1400, endSec: 1435 }),
  ];
}

function input(overrides: Partial<SecondPassInput> = {}): SecondPassInput {
  return {
    chunks: threeChunks(),
    evidence: nineProposals(),
    context: CONTEXT,
    ...overrides,
  };
}

/* -------------------------------------------------------------- happy path */

test("a second pass re-ranks stored proposals with zero ASR calls", () => {
  const result = planSecondPass(input());

  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.plan.asrCalls, 0);
  assert.equal(result.plan.reusedTranscripts, 3);
  assert.deepEqual(result.plan.reusedChunks, ["chunk-1", "chunk-2", "chunk-3"]);
  assert.equal(result.plan.considered, 9);
  assert.equal(result.plan.selection.target, 5);
  assert.equal(result.plan.selection.selected.length, 5);
  assert.equal(result.plan.plan.accepted.length, 5);
  assert.deepEqual(result.plan.skipped, []);
  assert.match(result.plan.note, /No ASR call was made/);
});

test("the per-chunk cap still applies to stored evidence", () => {
  const result = planSecondPass(input());

  assert.equal(result.ok, true);
  if (!result.ok) return;

  const perChunk = new Map<string, number>();
  for (const selected of result.plan.selection.selected) {
    perChunk.set(selected.chunkId, (perChunk.get(selected.chunkId) ?? 0) + 1);
  }
  for (const count of perChunk.values()) {
    assert.ok(count <= 3, `chunk contributed ${count} candidates`);
  }
});

test("the same evidence always re-ranks to the same order", () => {
  const first = planSecondPass(input());
  const second = planSecondPass(input());

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) return;

  const signature = (result: typeof first) =>
    result.plan.selection.selected.map(
      (candidate) => `${candidate.id}:${candidate.rank}:${candidate.score}`,
    );

  assert.deepEqual(signature(first), signature(second));
});

test("a changed brief re-scores the stored proposals without new evidence", () => {
  const rows = [
    evidence({
      id: "on-brief",
      chunkId: "chunk-1",
      startSec: 100,
      endSec: 135,
      hook: "The surprising truth about pricing",
      title: "Pricing",
      description: "A clear explanation of pricing.",
      scores: {
        transcript: 0.5,
        audio: 0.3,
        visual: 0.2,
        chat: 0.1,
        modelConfidence: 0.5,
        briefMatch: 0,
        total: 0.5,
      },
    }),
    evidence({
      id: "off-brief",
      chunkId: "chunk-1",
      startSec: 300,
      endSec: 335,
      hook: "A cat walks across the desk",
      title: "Cat",
      description: "A cat interrupts the recording.",
      scores: {
        transcript: 0.5,
        audio: 0.3,
        visual: 0.2,
        chat: 0.1,
        modelConfidence: 0.5,
        briefMatch: 0,
        total: 0.5,
      },
    }),
  ];

  const withoutBrief = planSecondPass(
    input({
      chunks: [chunk()],
      evidence: rows,
      context: { ...CONTEXT, targetClips: 3 },
    }),
  );
  const withBrief = planSecondPass(
    input({
      chunks: [chunk()],
      evidence: rows,
      context: {
        ...CONTEXT,
        targetClips: 3,
        brief: "pricing and business models",
      },
    }),
  );

  assert.equal(withoutBrief.ok, true);
  assert.equal(withBrief.ok, true);
  if (!withoutBrief.ok || !withBrief.ok) return;

  const scoreOf = (result: typeof withoutBrief, id: string) =>
    result.plan.selection.selected.find((candidate) => candidate.id === id)
      ?.score ?? -1;

  assert.ok(
    scoreOf(withBrief, "on-brief") > scoreOf(withoutBrief, "on-brief"),
    "the brief should raise the matching candidate's score",
  );
});

/* ---------------------------------------------------------------- refusals */

test("a proposal whose chunk cannot prove its transcript refuses the pass", () => {
  const chunks = threeChunks();
  chunks[0] = chunk({ status: "FAILED" });

  const result = planSecondPass(input({ chunks }));

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "TRANSCRIPT_MISSING");
  assert.deepEqual(result.chunkIds, ["chunk-1"]);
  assert.match(result.message, /Nothing was transcribed/);
});

test("a chunk with an empty transcript key is not reusable", () => {
  const result = planSecondPass(
    input({
      chunks: [chunk({ transcriptKey: "   " })],
      evidence: [evidence()],
    }),
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "TRANSCRIPT_MISSING");
});

test("only approvals and rejections is nothing to re-rank", () => {
  const result = planSecondPass(
    input({
      evidence: [
        evidence({ id: "approved", status: "APPROVED" }),
        evidence({ id: "rejected", status: "REJECTED" }),
      ],
    }),
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "NO_EVIDENCE");
  assert.match(result.message, /never re-ranked/);
});

test("a source with no chunks is refused", () => {
  const result = planSecondPass(input({ chunks: [], evidence: [] }));

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "NO_CHUNKS");
});

test("a proposal with unusable signals is skipped, not scored as zero", () => {
  const result = planSecondPass(
    input({
      chunks: [chunk()],
      evidence: [
        evidence({ id: "good" }),
        evidence({
          id: "bad",
          chunkId: "chunk-1",
          startSec: 300,
          endSec: 335,
          scores: { transcript: 0.8 },
        }),
      ],
    }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.plan.skipped.length, 1);
  assert.equal(result.plan.skipped[0]?.id, "bad");
  assert.match(result.plan.skipped[0]?.reason ?? "", /incomplete|outside/);
  assert.equal(result.plan.considered, 1);
});

test("an out-of-range signal is refused rather than clamped", () => {
  const result = planSecondPass(
    input({
      chunks: [chunk()],
      evidence: [
        evidence({
          scores: {
            transcript: 1.4,
            audio: 0.5,
            visual: 0.4,
            chat: 0.2,
            modelConfidence: 0.7,
          },
        }),
      ],
    }),
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "NO_EVIDENCE");
});

/* -------------------------------------------------------------------- caps */

test("approved rows in other chunks count against the source cap", () => {
  const rows = [
    evidence({ id: "p1", chunkId: "chunk-1", startSec: 100, endSec: 135 }),
    evidence({ id: "p2", chunkId: "chunk-1", startSec: 200, endSec: 235 }),
    evidence({ id: "p3", chunkId: "chunk-1", startSec: 300, endSec: 335 }),
    evidence({
      id: "a1",
      chunkId: "chunk-2",
      startSec: 650,
      endSec: 685,
      status: "APPROVED",
    }),
    evidence({
      id: "a2",
      chunkId: "chunk-2",
      startSec: 750,
      endSec: 785,
      status: "APPROVED",
    }),
    evidence({
      id: "a3",
      chunkId: "chunk-2",
      startSec: 850,
      endSec: 885,
      status: "REJECTED",
    }),
  ];

  const result = planSecondPass(
    input({
      chunks: [
        chunk(),
        chunk({ id: "chunk-2", index: 1, startSec: 570, endSec: 1170 }),
      ],
      evidence: rows,
      context: { ...CONTEXT, targetClips: 5 },
      maxCandidates: 4,
    }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.plan.plan.max, 4);
  assert.equal(result.plan.plan.accepted.length, 1);
  assert.equal(result.plan.plan.dropped.length, 2);
  for (const accepted of result.plan.plan.accepted) {
    assert.ok(
      accepted.chunkId === "chunk-1",
      "only proposals are rewritten, never approvals",
    );
  }
});

test("a full source writes nothing and says why", () => {
  const rows = [
    evidence({ id: "p1", chunkId: "chunk-1" }),
    evidence({
      id: "a1",
      chunkId: "chunk-2",
      startSec: 650,
      endSec: 685,
      status: "APPROVED",
    }),
    evidence({
      id: "a2",
      chunkId: "chunk-2",
      startSec: 750,
      endSec: 785,
      status: "APPROVED",
    }),
  ];

  const result = planSecondPass(
    input({
      chunks: [
        chunk(),
        chunk({ id: "chunk-2", index: 1, startSec: 570, endSec: 1170 }),
      ],
      evidence: rows,
      maxCandidates: 2,
    }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.plan.plan.accepted.length, 0);
  assert.equal(result.plan.plan.dropped.length, 1);
  assert.match(result.plan.note, /already holds its 2-candidate maximum/);
});

test("a chunk that loses every proposal is still marked for rewrite", () => {
  const rows = [
    // Too short to validate, so every proposal in chunk-1 is rejected.
    evidence({ id: "short-a", chunkId: "chunk-1", startSec: 100, endSec: 105 }),
    evidence({ id: "short-b", chunkId: "chunk-1", startSec: 200, endSec: 205 }),
    evidence({
      id: "valid",
      chunkId: "chunk-2",
      startSec: 650,
      endSec: 685,
    }),
  ];

  const result = planSecondPass(
    input({
      chunks: [
        chunk(),
        chunk({ id: "chunk-2", index: 1, startSec: 570, endSec: 1170 }),
      ],
      evidence: rows,
      context: { ...CONTEXT, targetClips: 3 },
    }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.ok(
    result.plan.rewrittenChunks.includes("chunk-1"),
    "stale proposals in chunk-1 must be cleared even though none were selected",
  );
  assert.deepEqual(
    result.plan.selection.selected.map((candidate) => candidate.id),
    ["valid"],
  );
});

test("a row whose chunk is missing is skipped", () => {
  const result = planSecondPass(
    input({
      chunks: [chunk()],
      evidence: [
        evidence({ id: "good" }),
        evidence({
          id: "orphan",
          chunkId: "chunk-9",
          startSec: 100,
          endSec: 135,
        }),
      ],
    }),
  );

  // The orphan's chunk is not in the proposal-chunk list check because it is
  // not a real chunk, so the pass refuses rather than silently dropping it.
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "TRANSCRIPT_MISSING");
  assert.deepEqual(result.chunkIds, ["chunk-9"]);
});
