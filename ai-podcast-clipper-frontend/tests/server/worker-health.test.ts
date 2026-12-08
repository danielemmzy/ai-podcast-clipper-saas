/**
 * The authenticated health check, against a fake worker.
 *
 * Every case here is a distinct answer an operator has to be able to tell apart:
 * a bad token is not a dead worker, a 404 is not a 500, and a worker that
 * answers 200 with `ready: false` is emphatically not "healthy". The suite also
 * proves the check cannot dispatch anything — the only request it may make is
 * `GET /v1/health`.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createHttpGateway } from "../../src/server/http-gateway.ts";
import { checkWorkerHealth } from "../../src/server/worker-health.ts";

const TOKEN = "test-bearer-token-value";

interface Captured {
  url: string;
  method: string;
  authorization: string | undefined;
}

function gatewayWith(
  respond: (captured: Captured) => Response | Promise<Response>,
  captured: Captured[] = [],
  options: { bodyTimeoutMs?: number; requestTimeoutMs?: number } = {},
) {
  const fetchFn = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const record: Captured = {
      url: String(input),
      method: init?.method ?? "GET",
      authorization: headers.authorization ?? headers.Authorization,
    };
    captured.push(record);
    return respond(record);
  }) as unknown as typeof fetch;

  return createHttpGateway({
    baseUrl: "https://worker.example.test",
    token: TOKEN,
    fetchFn,
    ...options,
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function healthy(overrides: Record<string, unknown> = {}) {
  return {
    ffmpeg: true,
    ffprobe: true,
    ytdlp: false,
    fonts: false,
    diskFreeMb: 500_000,
    asrLocal: false,
    asrRemote: true,
    buildId: "build-1",
    modelId: "large-v2",
    volumeWarm: true,
    ready: true,
    pipelineSource: "measured",
    pipeline: { media: true, asr: true, observations: true, upload: true },
    ...overrides,
  };
}

describe("worker health: happy path", () => {
  it("reports ok with the stage map and sends the bearer token", async () => {
    const captured: Captured[] = [];
    const gateway = gatewayWith(() => json(200, healthy()), captured);

    const report = await checkWorkerHealth(gateway, { secrets: [TOKEN] });

    assert.equal(report.outcome, "ok");
    assert.deepEqual(report.reasons, []);
    assert.deepEqual(report.readyStages, [
      "media",
      "asr",
      "observations",
      "upload",
    ]);
    assert.deepEqual(report.unreadyStages, []);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.method, "GET");
    assert.match(captured[0]!.url, /\/v1\/health$/);
    assert.equal(captured[0]!.authorization, `Bearer ${TOKEN}`);
  });

  it("makes exactly one request and never asks for a scan", async () => {
    const captured: Captured[] = [];
    const gateway = gatewayWith(() => json(200, healthy()), captured);
    await checkWorkerHealth(gateway);
    assert.equal(captured.length, 1);
    assert.ok(
      captured.every((request) => !/\/v1\/scan/.test(request.url)),
      "the health check must not touch /v1/scan",
    );
    assert.ok(captured.every((request) => request.method === "GET"));
  });
});

describe("worker health: authentication", () => {
  it("distinguishes a rejected token (401)", async () => {
    const gateway = gatewayWith(() => json(401, { detail: "unauthorized" }));
    const report = await checkWorkerHealth(gateway, { secrets: [TOKEN] });
    assert.equal(report.outcome, "unauthenticated");
    assert.equal(report.status, 401);
    assert.equal(report.health, undefined);
  });

  it("distinguishes a forbidden identity (403)", async () => {
    const gateway = gatewayWith(() => json(403, { detail: "forbidden" }));
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "forbidden");
    assert.equal(report.status, 403);
  });

  it("distinguishes a wrong route (404)", async () => {
    const gateway = gatewayWith(() => json(404, { detail: "not found" }));
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "not-found");
    assert.equal(report.status, 404);
  });

  it("distinguishes a rate limit (429)", async () => {
    const gateway = gatewayWith(() => json(429, { detail: "slow down" }));
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "rate-limited");
  });

  it("distinguishes a server error (500)", async () => {
    const gateway = gatewayWith(() => json(500, { detail: "boom" }));
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "server-error");
  });

  it("never puts the token in a failure message", async () => {
    const gateway = gatewayWith(() =>
      json(401, { detail: `bad token=${TOKEN}` }),
    );
    const report = await checkWorkerHealth(gateway, { secrets: [TOKEN] });
    assert.ok(!report.message.includes(TOKEN));
    assert.equal(report.outcome, "unauthenticated");
  });
});

describe("worker health: transport", () => {
  it("reports a refused connection as unreachable", async () => {
    const gateway = createHttpGateway({
      baseUrl: "https://worker.example.test",
      token: TOKEN,
      fetchFn: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "unreachable");
  });

  it("reports a request timeout as timeout", async () => {
    const gateway = createHttpGateway({
      baseUrl: "https://worker.example.test",
      token: TOKEN,
      requestTimeoutMs: 30,
      fetchFn: (async () => {
        const error = new Error("timed out");
        error.name = "TimeoutError";
        throw error;
      }) as unknown as typeof fetch,
    });
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "timeout");
  });

  it("reports a stalled body as timeout rather than hanging", async () => {
    const gateway = createHttpGateway({
      baseUrl: "https://worker.example.test",
      token: TOKEN,
      bodyTimeoutMs: 30,
      fetchFn: (async () =>
        new Response(
          new ReadableStream({
            start() {
              // Never enqueue and never close.
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    });
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "timeout");
  });
});

describe("worker health: malformed answers", () => {
  it("refuses a non-JSON 200", async () => {
    const gateway = gatewayWith(
      () => new Response("<html>hi</html>", { status: 200 }),
    );
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "malformed");
  });

  it("refuses an empty 200 body", async () => {
    const gateway = gatewayWith(() => new Response("", { status: 200 }));
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "malformed");
  });

  it("refuses a 200 that is JSON but not a health document", async () => {
    const gateway = gatewayWith(() => json(200, { hello: "world" }));
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "malformed");
    assert.match(report.message, /contract/);
  });

  it("refuses a health document with a negative disk figure", async () => {
    const gateway = gatewayWith(() => json(200, healthy({ diskFreeMb: -1 })));
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "malformed");
  });
});

describe("worker health: availability is not readiness", () => {
  it("reports not-ready when the worker says ready:false", async () => {
    const gateway = gatewayWith(() =>
      json(200, healthy({ ready: false, asrRemote: false })),
    );
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "not-ready");
    assert.ok(report.reasons.length >= 2);
    assert.match(report.reasons.join(" "), /remote ASR/);
    assert.match(report.reasons.join(" "), /pipeline/);
  });

  it("names each unavailable stage", async () => {
    for (const stage of ["media", "asr", "observations", "upload"] as const) {
      const gateway = gatewayWith(() =>
        json(
          200,
          healthy({
            pipeline: {
              media: stage !== "media",
              asr: stage !== "asr",
              observations: stage !== "observations",
              upload: stage !== "upload",
            },
          }),
        ),
      );
      const report = await checkWorkerHealth(gateway);
      assert.equal(report.outcome, "not-ready", `stage ${stage} should block`);
      assert.ok(
        report.unreadyStages.includes(stage),
        `expected ${stage} in ${report.unreadyStages.join(",")}`,
      );
      assert.match(report.reasons.join(" "), new RegExp(stage));
    }
  });

  it("treats a missing pipeline block as not ready", async () => {
    const { pipeline: _omit, ...withoutPipeline } = healthy();
    const gateway = gatewayWith(() => json(200, withoutPipeline));
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "not-ready");
    assert.match(report.reasons.join(" "), /missing/);
    assert.equal(report.unreadyStages.length, 4);
  });

  it("treats a missing buildId as not ready", async () => {
    const gateway = gatewayWith(() =>
      json(200, healthy({ buildId: undefined })),
    );
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "not-ready");
    assert.match(report.reasons.join(" "), /buildId/);
  });

  it("does not fail on a cold volume unless it was asked to", async () => {
    const cold = healthy({ volumeWarm: false });
    const lenient = await checkWorkerHealth(gatewayWith(() => json(200, cold)));
    assert.equal(lenient.outcome, "ok");
    const strict = await checkWorkerHealth(
      gatewayWith(() => json(200, cold)),
      {
        requireVolumeWarm: true,
      },
    );
    assert.equal(strict.outcome, "not-ready");
    assert.match(strict.reasons.join(" "), /cold/);
  });

  it("reports missing ffmpeg and ffprobe as separate reasons", async () => {
    const gateway = gatewayWith(() =>
      json(200, healthy({ ffmpeg: false, ffprobe: false })),
    );
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "not-ready");
    assert.match(report.reasons.join(" "), /ffmpeg is missing/);
    assert.match(report.reasons.join(" "), /ffprobe is missing/);
  });

  it("enforces the remote disk budget", async () => {
    const gateway = gatewayWith(() => json(200, healthy({ diskFreeMb: 10 })));
    const report = await checkWorkerHealth(gateway);
    assert.equal(report.outcome, "not-ready");
    assert.match(report.reasons.join(" "), /free/i);
  });
});
