/**
 * The health verdict: what counts as ready, and what must never count.
 *
 * The expensive mistake this pins down is calling a worker ready because its
 * HTTP route answered. Every test below that could pass with transport success
 * alone is a test that would have missed it.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Health } from "../../src/lib/contracts.ts";
import {
  evaluatePipelineReadiness,
  summariseHealth,
} from "../../src/lib/pipeline/health.ts";
import type { HealthCheck } from "../../src/lib/pipeline/health.ts";

const ALL_OK: HealthCheck[] = [
  { name: "database", state: "ok", message: "query answered" },
  { name: "storage", state: "ok", message: "bucket answered" },
  { name: "inngest", state: "ok", message: "events are sent" },
  { name: "worker", state: "ok", message: "worker answered" },
  { name: "pipeline", state: "ok", message: "every stage ready" },
];

function without(name: HealthCheck["name"]): HealthCheck[] {
  return ALL_OK.filter((check) => check.name !== name);
}

function replace(check: HealthCheck): HealthCheck[] {
  return ALL_OK.map((existing) =>
    existing.name === check.name ? check : existing,
  );
}

describe("summariseHealth", () => {
  it("is ok and ready when every dependency is ok", () => {
    const summary = summariseHealth(ALL_OK);
    assert.deepEqual(summary, { status: "ok", ready: true, blockers: [] });
  });

  it("is unhealthy when a dependency is down", () => {
    const summary = summariseHealth(
      replace({ name: "database", state: "down", message: "refused" }),
    );
    assert.equal(summary.status, "unhealthy");
    assert.equal(summary.ready, false);
    assert.deepEqual(summary.blockers, ["database"]);
  });

  it("is degraded, not ok, when a dependency is unknown", () => {
    const summary = summariseHealth(
      replace({ name: "storage", state: "unknown", message: "no answer" }),
    );
    assert.equal(summary.status, "degraded");
    assert.equal(summary.ready, false);
  });

  it("keeps a deliberately disabled worker from reading as ready", () => {
    const summary = summariseHealth(
      replace({ name: "worker", state: "disabled", message: "switched off" }),
    );
    assert.equal(summary.status, "degraded");
    assert.equal(summary.ready, false);
    assert.deepEqual(summary.blockers, ["worker"]);
  });

  it("treats a missing check as a blocker, never as fine", () => {
    const summary = summariseHealth(without("inngest"));
    assert.equal(summary.ready, false);
    assert.deepEqual(summary.blockers, ["inngest"]);
    // A missing check is not evidence of a down dependency.
    assert.equal(summary.status, "ok");
  });

  it("lists blockers in report order, not input order", () => {
    const summary = summariseHealth([
      ...ALL_OK.filter((check) => check.name !== "storage").reverse(),
      { name: "database", state: "down", message: "refused" },
    ]);
    assert.deepEqual(summary.blockers, ["database", "storage"]);
  });
});

function health(overrides: Partial<Health> = {}): Health {
  return {
    ffmpeg: true,
    ffprobe: true,
    ytdlp: false,
    fonts: true,
    diskFreeMb: 500_000,
    asrLocal: false,
    asrRemote: true,
    ready: true,
    pipeline: { media: true, asr: true, observations: true, upload: true },
    pipelineSource: "measured",
    ...overrides,
  };
}

describe("evaluatePipelineReadiness", () => {
  it("is ready only when the body says so and every stage is measured", () => {
    const verdict = evaluatePipelineReadiness({ health: health(), attested: false });
    assert.deepEqual(verdict, { ready: true, reasons: [], source: "measured" });
  });

  it("is not ready with no health body at all", () => {
    const verdict = evaluatePipelineReadiness({ health: null, attested: true });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.source, "none");
  });

  it("does not read an answered endpoint as a ready pipeline", () => {
    const verdict = evaluatePipelineReadiness({
      health: health({
        ready: false,
        pipeline: { media: false, asr: false, observations: false, upload: false },
        pipelineSource: "declared",
      }),
      attested: false,
    });
    assert.equal(verdict.ready, false);
    // ready=false, the four missing stages, and declared stages nobody attested.
    assert.equal(verdict.reasons.length, 3);
    assert.match(verdict.reasons.join(" "), /ready=false/);
    assert.match(verdict.reasons.join(" "), /media, asr, observations, upload/);
  });

  it("counts an omitted stage as unready, not as fine", () => {
    const verdict = evaluatePipelineReadiness({
      health: health({
        pipeline: { media: true, asr: true, observations: true } as Health["pipeline"],
      }),
      attested: true,
    });
    assert.equal(verdict.ready, false);
    assert.match(verdict.reasons.join(" "), /stages not ready: upload/);
  });

  it("accepts declared stages only with the operator attestation", () => {
    const declared = health({ pipelineSource: "declared" });
    const refused = evaluatePipelineReadiness({ health: declared, attested: false });
    assert.equal(refused.ready, false);
    assert.match(refused.reasons.join(" "), /WORKER_PIPELINE_READY/);

    const accepted = evaluatePipelineReadiness({ health: declared, attested: true });
    assert.equal(accepted.ready, true);
    assert.equal(accepted.source, "declared");
  });

  it("prefers measured stages over an attestation", () => {
    const verdict = evaluatePipelineReadiness({
      health: health({ pipelineSource: "measured" }),
      attested: true,
    });
    assert.equal(verdict.source, "measured");
  });
});
