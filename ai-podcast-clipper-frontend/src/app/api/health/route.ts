/**
 * `GET /api/health` — liveness and readiness in one document.
 *
 * Public callers get the two facts that are safe to publish: is the app
 * answering, and can it process a source right now. The per-dependency detail —
 * host names, error text, stage flags — is only returned to a signed-in
 * operator, because a health page is a map of the infrastructure and this is an
 * operator-only install.
 *
 * No probe dispatches work, starts a container or spends money: a `SELECT 1`, a
 * bucket HEAD and one `GET /v1/health` on the worker's CPU container.
 *
 * Status mapping follows `summariseHealth`: `unhealthy` (200 with the same body,
 * so a monitor can read the reason rather than guessing from a status code) is
 * returned with HTTP 503 so an uptime check fails loudly.
 */

import { HeadBucketCommand } from "@aws-sdk/client-s3";

import { resolveInngestHealthConfig } from "~/lib/pipeline/inngest-config";
import {
  workerEnvFromProcess,
  resolveWorkerConfig,
} from "~/lib/pipeline/worker-config";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { probeHealth } from "~/server/health-probe";
import type { HealthProbeDeps } from "~/server/health-probe";
import { log } from "~/server/log";
import { createHttpGateway } from "~/server/http-gateway";
import { FakeGateway } from "~/server/fake-gateway";
import { s3Bucket, s3Client } from "~/server/s3";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function workerProbe(): HealthProbeDeps["worker"] {
  let config;
  try {
    config = resolveWorkerConfig(workerEnvFromProcess());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      host: "unconfigured",
      health: () => Promise.reject(new Error(message)),
    };
  }

  if (!config.ok) {
    return {
      host: "unconfigured",
      health: () => Promise.reject(new Error(config.problem.message)),
    };
  }

  if (config.config.mode === "disabled") return null;

  if (config.config.mode === "fake") {
    const fake = new FakeGateway();
    return { host: "in-memory fake", health: () => fake.health() };
  }

  const client = createHttpGateway({
    baseUrl: config.config.baseUrl,
    ...(config.config.token === undefined
      ? {}
      : { token: config.config.token }),
  });
  const host = new URL(config.config.baseUrl).host;
  return { host, health: () => client.health() };
}

function inngestConfig(): HealthProbeDeps["inngest"] {
  return resolveInngestHealthConfig({
    dev: process.env.INNGEST_DEV,
    eventKey: process.env.INNGEST_EVENT_KEY,
    signingKey: process.env.INNGEST_SIGNING_KEY,
    production: process.env.NODE_ENV === "production",
  });
}

export async function GET(): Promise<Response> {
  const session = await auth();
  const operator = session?.user?.id !== undefined;

  const report = await probeHealth({
    pingDatabase: () => db.$queryRaw`SELECT 1`,
    headStorage: () => s3Client.send(new HeadBucketCommand({ Bucket: s3Bucket })),
    worker: workerProbe(),
    inngest: inngestConfig(),
    attested: (process.env.WORKER_PIPELINE_READY ?? "").trim() === "1",
  });

  const httpStatus = report.summary.status === "unhealthy" ? 503 : 200;

  // Logged for every caller, not just the operator: a monitor polling this
  // route is exactly when a degraded dependency must leave a trace. Names and
  // states only — no host, no error text.
  if (report.summary.status !== "ok") {
    log.warn({
      event: "health.degraded",
      fields: {
        status: report.summary.status,
        blockers: report.summary.blockers.join(","),
        states: report.checks
          .map((entry) => `${entry.name}:${entry.state}`)
          .join(","),
        pipeline: report.pipeline.source,
      },
      // The message is already redacted by the probe and again by the logger;
      // without it a "database down" line says nothing actionable.
      ...(report.checks.find((entry) => entry.state === "down") === undefined
        ? {}
        : {
            error: report.checks.find((entry) => entry.state === "down")!
              .message,
          }),
    });
  }

  if (!operator) {
    return Response.json(
      {
        status: report.summary.status,
        ready: report.summary.ready,
        checkedAt: report.checkedAt,
      },
      { status: httpStatus, headers: { "cache-control": "no-store" } },
    );
  }

  return Response.json(
    {
      status: report.summary.status,
      ready: report.summary.ready,
      blockers: report.summary.blockers,
      checkedAt: report.checkedAt,
      durationMs: report.durationMs,
      pipeline: report.pipeline,
      checks: report.checks,
      // Identity only: the same fields the build already publishes.
      app: { version: process.env.npm_package_version ?? "unknown" },
    },
    { status: httpStatus, headers: { "cache-control": "no-store" } },
  );
}
