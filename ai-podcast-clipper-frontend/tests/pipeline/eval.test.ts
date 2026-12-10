/**
 * The eval sheet and the acceptance verdict.
 *
 * The sheet is checked against the same rules the product enforces (a supported
 * host, the seven hour ceiling), so an invalid slot is found before a paid run
 * rather than during one. The verdict separates "this run is broken" from "this
 * run is disappointing", because only one of those blocks the evaluation.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  EVAL_MAX_DURATION_SEC,
  evaluateSourceAcceptance,
  planEvalRun,
  summariseEvalRun,
  validateEvalSheet,
} from "../../src/lib/pipeline/eval.ts";
import type {
  EvalCandidateFacts,
  EvalChunkFacts,
  EvalSheet,
  EvalSlot,
} from "../../src/lib/pipeline/eval.ts";

function slot(overrides: Partial<EvalSlot> = {}): EvalSlot {
  return {
    id: 1,
    category: "podcast",
    targetDurationSec: [5400, 7200],
    platform: "youtube",
    url: null,
    approved: false,
    ...overrides,
  };
}

function sheet(slots: EvalSlot[]): EvalSheet {
  return { approvedByOperator: true, slots };
}

const approvedYouTube = slot({
  id: 1,
  approved: true,
  url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  rightsNote: "Official channel, public video, evaluated by the owner.",
});

describe("validateEvalSheet", () => {
  it("accepts an unapproved, empty slot — today's sheet", () => {
    const verdict = validateEvalSheet(sheet([slot()]));
    assert.equal(verdict.ok, true);
    assert.deepEqual(verdict.approved, []);
  });

  it("accepts an approved slot with a URL, a rights note and a matching platform", () => {
    const verdict = validateEvalSheet(sheet([approvedYouTube]));
    assert.equal(verdict.ok, true);
    assert.deepEqual(
      verdict.approved.map((entry) => entry.id),
      [1],
    );
  });

  it("refuses approval without a URL", () => {
    const verdict = validateEvalSheet(
      sheet([slot({ approved: true, rightsNote: "public" })]),
    );
    assert.equal(verdict.ok, false);
    assert.equal(verdict.problems[0]?.code, "APPROVED_WITHOUT_URL");
  });

  it("refuses approval without a rights note", () => {
    const verdict = validateEvalSheet(
      sheet([slot({ ...approvedYouTube, rightsNote: undefined })]),
    );
    assert.equal(verdict.problems[0]?.code, "APPROVED_WITHOUT_RIGHTS");
  });

  it("refuses a URL whose host is not a supported public source", () => {
    const verdict = validateEvalSheet(
      sheet([slot({ ...approvedYouTube, url: "https://example.com/v/123" })]),
    );
    assert.equal(verdict.problems[0]?.code, "UNSUPPORTED_URL");
  });

  it("refuses a platform that disagrees with the link", () => {
    const verdict = validateEvalSheet(
      sheet([slot({ ...approvedYouTube, platform: "twitch" })]),
    );
    assert.equal(verdict.problems[0]?.code, "URL_PLATFORM_MISMATCH");
  });

  it("refuses a target longer than the product ceiling", () => {
    const verdict = validateEvalSheet(
      sheet([
        slot({
          targetDurationSec: [0, EVAL_MAX_DURATION_SEC + 1],
        }),
      ]),
    );
    assert.equal(verdict.problems[0]?.code, "TOO_LONG");
  });

  it("refuses an inverted duration range and a duplicate id", () => {
    const verdict = validateEvalSheet(
      sheet([
        slot({ id: 1, targetDurationSec: [600, 60] }),
        slot({ id: 1 }),
      ]),
    );
    const codes = verdict.problems.map((problem) => problem.code);
    assert.ok(codes.includes("BAD_DURATION"));
    assert.ok(codes.includes("DUPLICATE_ID"));
  });

  it("refuses a dependency on a slot that does not exist, and on itself", () => {
    const verdict = validateEvalSheet(
      sheet([
        slot({ id: 9, runsOnlyAfter: [1, 2, 9] }),
      ]),
    );
    const codes = verdict.problems.map((problem) => problem.code);
    assert.ok(codes.includes("UNKNOWN_DEPENDENCY"));
    assert.ok(codes.includes("SELF_DEPENDENCY"));
  });
});

describe("planEvalRun", () => {
  it("defers the long stream until every slot it depends on is approved", () => {
    const plan = planEvalRun(
      sheet([
        approvedYouTube,
        slot({
          id: 9,
          category: "long-stream",
          platform: "twitch",
          approved: true,
          url: "https://www.twitch.tv/videos/2929918154",
          rightsNote: "Public VOD with retained chat.",
          runsOnlyAfter: [1, 2],
        }),
      ]),
    );
    assert.deepEqual(
      plan.runnable.map((entry) => entry.id),
      [1],
    );
    assert.deepEqual(
      plan.deferred.map((entry) => entry.id),
      [9],
    );
    assert.equal(plan.ready, false);
  });

  it("is ready when every approved slot can run", () => {
    const plan = planEvalRun(sheet([approvedYouTube]));
    assert.equal(plan.ready, true);
    assert.deepEqual(plan.problems, []);
  });

  it("is not ready while a slot is invalid", () => {
    const plan = planEvalRun(
      sheet([slot({ approved: true, rightsNote: "public" })]),
    );
    assert.equal(plan.ready, false);
  });
});

const completedChunk: EvalChunkFacts = {
  id: "chunk-1",
  status: "COMPLETED",
  attempts: 1,
};

function candidate(overrides: Partial<EvalCandidateFacts> = {}): EvalCandidateFacts {
  return {
    id: "cand-1",
    chunkId: "chunk-1",
    startSec: 100,
    endSec: 130,
    status: "PROPOSED",
    score: 0.8,
    ...overrides,
  };
}

function facts(overrides: Partial<Parameters<typeof evaluateSourceAcceptance>[0]> = {}) {
  return {
    label: "slot 1 · podcast",
    sourceId: "source-1",
    durationSec: 6_000,
    status: "REVIEW",
    spentUsd: 0.05,
    chunks: [completedChunk],
    candidates: [
      candidate({ id: "a", startSec: 100, endSec: 130 }),
      candidate({ id: "b", startSec: 500, endSec: 530 }),
      candidate({ id: "c", startSec: 900, endSec: 935 }),
    ],
    ...overrides,
  };
}

describe("evaluateSourceAcceptance", () => {
  it("passes a source with three well-formed candidates", () => {
    const result = evaluateSourceAcceptance(facts());
    assert.equal(result.verdict, "pass");
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.weaknesses, []);
    assert.equal(result.counts.reviewable, 3);
  });

  it("fails a source with a chunk that did not complete", () => {
    const result = evaluateSourceAcceptance(
      facts({ chunks: [completedChunk, { id: "chunk-2", status: "FAILED", attempts: 3 }] }),
    );
    assert.equal(result.verdict, "fail");
    assert.match(result.failures.join(" "), /chunk-2/);
  });

  it("fails a source with no candidates", () => {
    const result = evaluateSourceAcceptance(facts({ candidates: [] }));
    assert.equal(result.verdict, "fail");
    assert.match(result.failures.join(" "), /no candidate/);
  });

  it("fails a clip shorter than the 20 s minimum", () => {
    const result = evaluateSourceAcceptance(
      facts({ candidates: [candidate({ id: "short", startSec: 10, endSec: 25 })] }),
    );
    assert.match(result.failures.join(" "), /outside 20–45 s/);
  });

  it("fails a clip longer than the 45 s maximum", () => {
    const result = evaluateSourceAcceptance(
      facts({ candidates: [candidate({ id: "long", startSec: 10, endSec: 70 })] }),
    );
    assert.match(result.failures.join(" "), /outside 20–45 s/);
  });

  it("fails a window that runs past the end of the source", () => {
    const result = evaluateSourceAcceptance(
      facts({
        durationSec: 200,
        candidates: [candidate({ id: "late", startSec: 180, endSec: 210 })],
      }),
    );
    assert.match(result.failures.join(" "), /outside the 200 s source/);
  });

  it("fails more than three candidates from one chunk", () => {
    const crowded = [
      candidate({ id: "a", startSec: 0, endSec: 25 }),
      candidate({ id: "b", startSec: 100, endSec: 125 }),
      candidate({ id: "c", startSec: 200, endSec: 225 }),
      candidate({ id: "d", startSec: 300, endSec: 325 }),
    ];
    const result = evaluateSourceAcceptance(facts({ candidates: crowded }));
    assert.match(result.failures.join(" "), /over the 3 cap/);
  });

  it("fails two candidates that substantially overlap", () => {
    const result = evaluateSourceAcceptance(
      facts({
        candidates: [
          candidate({ id: "a", startSec: 100, endSec: 130 }),
          candidate({ id: "b", startSec: 105, endSec: 130 }),
        ],
      }),
    );
    assert.match(result.failures.join(" "), /overlap/);
  });

  it("does not fail two candidates in different chunks that share a boundary", () => {
    const result = evaluateSourceAcceptance(
      facts({
        chunks: [completedChunk, { id: "chunk-2", status: "COMPLETED", attempts: 1 }],
        candidates: [
          candidate({ id: "a", chunkId: "chunk-1", startSec: 570, endSec: 600 }),
          candidate({ id: "b", chunkId: "chunk-2", startSec: 600, endSec: 630 }),
        ],
      }),
    );
    assert.deepEqual(result.failures, []);
    // Two candidates is below the 3–8 target: weak, not broken.
    assert.equal(result.verdict, "weak");
  });

  it("calls a run with fewer than three candidates weak, not failed", () => {
    const result = evaluateSourceAcceptance(
      facts({ candidates: [candidate({ id: "only", startSec: 100, endSec: 130 })] }),
    );
    assert.equal(result.verdict, "weak");
    assert.match(result.weaknesses.join(" "), /target is 3–8/);
  });

  it("calls an unfinished source weak and names the chunks still owed", () => {
    const result = evaluateSourceAcceptance(
      facts({ chunks: [completedChunk, { id: "chunk-2", status: "RUNNING", attempts: 1 }] }),
    );
    assert.equal(result.verdict, "weak");
    assert.match(result.weaknesses.join(" "), /still not completed/);
  });

  it("fails a source with no measured duration", () => {
    const result = evaluateSourceAcceptance(facts({ durationSec: null }));
    assert.match(result.failures.join(" "), /no measured duration/);
  });
});

describe("summariseEvalRun", () => {
  const pass = evaluateSourceAcceptance(facts());
  const fail = evaluateSourceAcceptance(facts({ candidates: [] }));

  it("passes when every source passed and spend is inside the ceiling", () => {
    const summary = summariseEvalRun([pass], { ceilingUsd: 22 });
    assert.equal(summary.pass, true);
    assert.deepEqual(summary.reasons, []);
    assert.equal(summary.totals.passed, 1);
  });

  it("fails when any source failed", () => {
    const summary = summariseEvalRun([pass, fail], { ceilingUsd: 22 });
    assert.equal(summary.pass, false);
    assert.match(summary.reasons.join(" "), /1 source\(s\) failed/);
    assert.equal(summary.totals.failed, 1);
  });

  it("fails when spend crosses the ceiling", () => {
    const expensive = evaluateSourceAcceptance(facts({ spentUsd: 30 }));
    const summary = summariseEvalRun([expensive], { ceilingUsd: 22 });
    assert.equal(summary.pass, false);
    assert.match(summary.reasons.join(" "), /exceeded the 22\.00 ceiling/);
  });

  it("fails when nothing was evaluated or no ceiling was given", () => {
    assert.equal(summariseEvalRun([], { ceilingUsd: 22 }).pass, false);
    assert.equal(summariseEvalRun([pass], { ceilingUsd: 0 }).pass, false);
  });
});
