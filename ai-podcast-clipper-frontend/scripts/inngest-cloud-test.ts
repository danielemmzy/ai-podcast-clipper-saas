/**
 * Send ONE side-effect-free `system/inngest.test.requested` event to Inngest
 * Cloud and verify the workflow actually ran.
 *
 *   node --env-file-if-exists=.env.local scripts/inngest-cloud-test.ts
 *
 * It refuses to run when INNGEST_DEV is set or either cloud key is missing.
 * It never sends a processing event. Success requires a completed cloud run
 * that echoes the request id; merely sending an event is not readiness.
 *
 * Exit codes: 0 verified, 1 not verified, 2 configuration, 3 send failed.
 */

import { randomBytes } from "node:crypto";
import { Inngest } from "inngest";

import { resolveInngestHealthConfig } from "../src/lib/pipeline/inngest-config.ts";
import { redactText } from "../src/lib/pipeline/log.ts";

const EXIT_OK = 0;
const EXIT_NOT_VERIFIED = 1;
const EXIT_CONFIG = 2;
const EXIT_SEND_FAILED = 3;

const POLL_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 3_000;

interface RunSummary {
  id?: unknown;
  status?: unknown;
  output?: unknown;
}

function asRuns(payload: unknown): RunSummary[] {
  if (typeof payload !== "object" || payload === null) return [];
  const record = payload as { data?: unknown; runs?: unknown };
  const list = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.runs)
      ? record.runs
      : [];
  return list.filter(
    (item): item is RunSummary => typeof item === "object" && item !== null,
  );
}

async function fetchJson(
  url: string,
  signingKey: string,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${signingKey}` },
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { ok: response.ok, status: response.status, body };
}

async function main(): Promise<number> {
  const config = resolveInngestHealthConfig({
    dev: process.env.INNGEST_DEV,
    eventKey: process.env.INNGEST_EVENT_KEY,
    signingKey: process.env.INNGEST_SIGNING_KEY,
  });
  if (!config.configured || config.mode !== "cloud") {
    console.error(
      JSON.stringify(
        {
          ok: false,
          stage: "config",
          mode: config.mode,
          missingVariables: config.missingVariables,
          note: "cloud verification requires INNGEST_EVENT_KEY, INNGEST_SIGNING_KEY and INNGEST_DEV unset",
        },
        null,
        2,
      ),
    );
    return EXIT_CONFIG;
  }

  const requestId = `cloud-test-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const inngest = new Inngest({ id: "ai-podcast-clipper-frontend", isDev: false });
  let eventId: string | undefined;
  try {
    const sent = await inngest.send({
      name: "system/inngest.test.requested",
      data: { requestId },
    });
    eventId = typeof sent.ids?.[0] === "string" ? sent.ids[0] : undefined;
  } catch (error) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          stage: "send",
          message:
            error instanceof Error
              ? redactText(error.message).replace(/\s+/g, " ").slice(0, 200)
              : "event send failed",
        },
        null,
        2,
      ),
    );
    return EXIT_SEND_FAILED;
  }
  if (eventId === undefined) {
    console.error(
      JSON.stringify({
        ok: false,
        stage: "send",
        message: "Inngest accepted no event id; cloud execution cannot be verified",
      }),
    );
    return EXIT_SEND_FAILED;
  }

  const signingKey = (process.env.INNGEST_SIGNING_KEY ?? "").trim();
  const apiBase = (
    (process.env.INNGEST_API_BASE ?? "").trim() || "https://api.inngest.com"
  ).replace(/\/+$/, "");
  const started = Date.now();
  let lastStatus: string | null = null;
  while (Date.now() - started < POLL_TIMEOUT_MS) {
    const listed = await fetchJson(
      `${apiBase}/v1/events/${encodeURIComponent(eventId)}/runs`,
      signingKey,
    );
    if (listed.ok) {
      const runs = asRuns(listed.body);
      for (const run of runs) {
        const status = typeof run.status === "string" ? run.status : null;
        lastStatus = status ?? lastStatus;
        if (status === "Completed" || status === "Succeeded") {
          let output: unknown = run.output;
          if (typeof run.id === "string" && output === undefined) {
            const detail = await fetchJson(
              `${apiBase}/v1/runs/${encodeURIComponent(run.id)}`,
              signingKey,
            );
            if (detail.ok && typeof detail.body === "object" && detail.body !== null) {
              output = (detail.body as { output?: unknown }).output;
            }
          }
          const text = JSON.stringify(output ?? null);
          if (text.includes(requestId)) {
            console.log(
              JSON.stringify(
                {
                  ok: true,
                  stage: "verified",
                  requestId,
                  eventId,
                  runId: typeof run.id === "string" ? run.id : null,
                  status,
                  verified: true,
                },
                null,
                2,
              ),
            );
            return EXIT_OK;
          }
          console.error(
            JSON.stringify({
              ok: false,
              stage: "verify",
              eventId,
              status,
              message: "run completed but its output did not contain the request id",
            }),
          );
          return EXIT_NOT_VERIFIED;
        }
        if (status === "Failed" || status === "Cancelled" || status === "Skipped") {
          console.error(
            JSON.stringify({
              ok: false,
              stage: "verify",
              eventId,
              status,
              message: "the cloud test workflow did not complete successfully",
            }),
          );
          return EXIT_NOT_VERIFIED;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  console.log(
    JSON.stringify(
      {
        ok: false,
        stage: "verify",
        eventId,
        status: lastStatus,
        message:
          "event was sent but no completed cloud run was observed within 90 s; check the Inngest dashboard and app sync",
        verified: false,
      },
      null,
      2,
    ),
  );
  return EXIT_NOT_VERIFIED;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(
      JSON.stringify({
        ok: false,
        message:
          error instanceof Error
            ? redactText(error.message).slice(0, 200)
            : "unexpected error",
      }),
    );
    process.exit(EXIT_NOT_VERIFIED);
  },
);
