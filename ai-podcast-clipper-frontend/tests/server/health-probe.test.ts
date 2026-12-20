/**
 * The probes themselves: bounded, redacted, and honest about the GPU.
 *
 * A fake clock is injected for latency, and every dependency is a plain
 * function, so a "timeout" is a promise that never settles rather than a slow
 * test.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Health } from "../../src/lib/contracts.ts";
import { probeHealth } from "../../src/server/health-probe.ts";
import type { HealthProbeDeps } from "../../src/server/health-probe.ts";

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

function deps(overrides: Partial<HealthProbeDeps> = {}): HealthProbeDeps {
  return {
    pingDatabase: async () => [{ "?column?": 1 }],
    headStorage: async () => ({}),
    worker: { host: "worker.example.modal.run", health: async () => health() },
    inngest: { configured: true, mode: "cloud" },
    attested: false,
    now: () => 0,
    ...overrides,
  };
}

function check(report: Awaited<ReturnType<typeof probeHealth>>, name: string) {
  const found = report.checks.find((candidate) => candidate.name === name);
  assert.ok(found, `expected a ${name} check`);
  return found;
}

describe("probeHealth", () => {
  it("reports every dependency and a ready system when all answer", async () => {
    const report = await probeHealth(deps());
    assert.deepEqual(
      report.checks.map((entry) => entry.name),
      ["database", "storage", "inngest", "worker", "pipeline"],
    );
    assert.deepEqual(report.summary, { status: "ok", ready: true, blockers: [] });
    assert.equal(report.pipeline.ready, true);
  });

  it("marks an unreachable database down without leaking its URL", async () => {
    const report = await probeHealth(
      deps({
        pingDatabase: async () => {
          throw new Error(
            "Can't reach database server at postgresql://user:pass@db.neon.tech:5432/neondb",
          );
        },
      }),
    );
    const database = check(report, "database");
    assert.equal(database.state, "down");
    assert.equal(report.summary.status, "unhealthy");
    assert.equal(report.summary.ready, false);
    assert.doesNotMatch(database.message, /pass@db\.neon\.tech/);
    assert.doesNotMatch(database.message, /5432/);
  });

  it("marks an unusable bucket down", async () => {
    const report = await probeHealth(
      deps({
        headStorage: async () => {
          throw new Error("Access Denied for bucket ai-podcast-clipper-daniel");
        },
      }),
    );
    const storage = check(report, "storage");
    assert.equal(storage.state, "down");
    assert.match(storage.message, /Access Denied/);
  });

  it("reports a disabled worker as disabled, never as ready", async () => {
    const report = await probeHealth(deps({ worker: null }));
    assert.equal(check(report, "worker").state, "disabled");
    assert.equal(check(report, "pipeline").state, "down");
    assert.equal(report.summary.ready, false);
  });

  it("does not call a worker ready because its endpoint answered", async () => {
    const report = await probeHealth(
      deps({
        worker: {
          host: "worker.example.modal.run",
          health: async () => health({ ready: false, pipelineSource: "declared" }),
        },
      }),
    );
    assert.equal(check(report, "worker").state, "ok");
    assert.equal(check(report, "pipeline").state, "degraded");
    assert.equal(report.pipeline.ready, false);
    assert.equal(report.summary.ready, false);
    assert.deepEqual(report.summary.blockers, ["pipeline"]);
  });

  it("accepts declared stages once the operator attests them", async () => {
    const report = await probeHealth(
      deps({
        attested: true,
        worker: {
          host: "worker.example.modal.run",
          health: async () => health({ pipelineSource: "declared" }),
        },
      }),
    );
    assert.equal(report.pipeline.ready, true);
    assert.equal(report.pipeline.source, "declared");
  });

  it("treats a hung worker as down at the deadline", async () => {
    const report = await probeHealth(
      deps({
        worker: {
          host: "worker.example.modal.run",
          health: () => new Promise<Health>(() => undefined),
        },
        timeoutMs: { worker: 10 },
      }),
    );
    const worker = check(report, "worker");
    assert.equal(worker.state, "down");
    assert.match(worker.message, /did not answer within 10 ms/);
  });

  it("reports Inngest as degraded, not ok, when events cannot be enqueued", async () => {
    const report = await probeHealth(
      deps({ inngest: { configured: false, mode: "unset" } }),
    );
    const inngest = check(report, "inngest");
    assert.equal(inngest.state, "degraded");
    assert.equal(report.summary.status, "degraded");
    assert.equal(report.summary.ready, false);
    assert.deepEqual(report.summary.blockers, ["inngest"]);
  });

  it("names missing Inngest variables when cloud configuration is incomplete", async () => {
    const report = await probeHealth(
      deps({
        inngest: {
          configured: false,
          mode: "unset",
          missingVariables: ["INNGEST_SIGNING_KEY"],
        },
      }),
    );
    const inngest = check(report, "inngest");
    assert.equal(inngest.state, "degraded");
    assert.match(inngest.message, /INNGEST_SIGNING_KEY/);
  });

  it("measures a round trip per check with the injected clock", async () => {
    // The database and storage probes run in parallel, so the clock is read in
    // whatever order they start and finish; what must hold is that every check
    // carries a non-negative measurement and the report carries a timestamp.
    let tick = 0;
    const report = await probeHealth(deps({ now: () => (tick += 7) }));
    for (const entry of report.checks) {
      if (entry.latencyMs !== undefined) {
        assert.ok(entry.latencyMs >= 0, `${entry.name} latency`);
      }
    }
    assert.ok(check(report, "database").latencyMs !== undefined);
    assert.ok(check(report, "storage").latencyMs !== undefined);
    assert.match(report.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  it("bounds a hung database probe at the deadline", async () => {
    const report = await probeHealth(
      deps({
        pingDatabase: () => new Promise<unknown>(() => undefined),
        timeoutMs: { database: 10 },
      }),
    );
    const database = check(report, "database");
    assert.equal(database.state, "down");
    assert.match(database.message, /did not answer within 10 ms/);
    assert.equal(report.summary.status, "unhealthy");
  });

  it("bounds a hung storage probe and reports a partial failure", async () => {
    const report = await probeHealth(
      deps({
        headStorage: () => new Promise<unknown>(() => undefined),
        timeoutMs: { storage: 10 },
      }),
    );
    assert.equal(check(report, "database").state, "ok");
    assert.equal(check(report, "storage").state, "down");
    assert.equal(report.pipeline.ready, true);
    assert.equal(report.summary.status, "unhealthy");
    assert.deepEqual(report.summary.blockers, ["storage"]);
  });

  it("redacts secrets from a worker failure message", async () => {
    const report = await probeHealth(
      deps({
        worker: {
          host: "worker.example.modal.run",
          health: async () => {
            throw new Error(
              "GET https://worker.example.modal.run/v1/health?token=secret-token-value returned 500 Authorization: Bearer super-secret-token",
            );
          },
        },
      }),
    );
    const worker = check(report, "worker");
    assert.equal(worker.state, "down");
    assert.doesNotMatch(worker.message, /secret-token-value/);
    assert.doesNotMatch(worker.message, /super-secret-token/);
  });

  it("reports the probes' names in a stable order however they finish", async () => {
    const report = await probeHealth(
      deps({
        pingDatabase: () => new Promise((resolve) => setTimeout(() => resolve(1), 5)),
      }),
    );
    assert.deepEqual(
      report.checks.map((entry) => entry.name),
      ["database", "storage", "inngest", "worker", "pipeline"],
    );
  });
});
