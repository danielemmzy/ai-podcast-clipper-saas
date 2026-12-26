/**
 * `GET /api/health/live` — process liveness only.
 *
 * Container hosts (Render, Docker, uptime monitors) need a cheap check that the
 * Node process is answering. It must not fail because a dependency is cold,
 * deliberately disabled or waiting for operator credentials; those belong to
 * `/api/health`, which is the readiness document and returns 503 when a
 * dependency is down.
 *
 * This route reads no environment, database, storage or worker. It returns no
 * diagnostics and no secrets.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(): Promise<Response> {
  return Response.json(
    { status: "ok", checkedAt: new Date().toISOString() },
    {
      status: 200,
      headers: { "cache-control": "no-store" },
    },
  );
}
