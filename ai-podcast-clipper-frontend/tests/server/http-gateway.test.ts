import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import {
  GatewayRejectedError,
  GatewayUnavailableError,
} from "../../src/server/gateway.ts";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  HttpWorkerGateway,
  createHttpGateway,
} from "../../src/server/http-gateway.ts";
import type { Health, ScanChunkRequest } from "../../src/lib/contracts.ts";

/* ------------------------------------------------------------------ harness */

interface Captured {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

type Handler = (
  request: IncomingMessage,
  body: string,
  response: ServerResponse,
) => void;

interface Server {
  baseUrl: string;
  requests: Captured[];
}

async function startServer(t: TestContext, handler: Handler): Promise<Server> {
  const requests: Captured[] = [];

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body,
      });
      // A client that aborts a timed-out request must not crash the fixture.
      response.on("error", () => undefined);
      handler(request, body, response);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );

  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

function json(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json" });
  response.end(text);
}

function gateway(baseUrl: string, extra: Record<string, unknown> = {}): HttpWorkerGateway {
  return new HttpWorkerGateway({ baseUrl, requestTimeoutMs: 2_000, ...extra });
}

const SCAN: ScanChunkRequest = {
  sourceId: "source-1",
  chunkId: "chunk-1",
  sectionId: "section-1",
  source: { kind: "UPLOAD", key: "sources/source-1/original" },
  startSec: 0,
  endSec: 600,
  asr: "modal",
  approvalId: "approval-1",
};

const RUN = { runId: "run-1", state: "running" as const, progress: 0 };

const HEALTH: Health = {
  ffmpeg: true,
  ffprobe: true,
  ytdlp: true,
  fonts: true,
  diskFreeMb: 5_000,
  asrLocal: false,
  asrRemote: true,
  buildId: "build-7",
  modelId: "whisper-small-int8",
  volumeWarm: true,
  ready: true,
  pipeline: {
    media: true,
    asr: true,
    observations: true,
    upload: true,
  },
  pipelineSource: "measured",
};

/* ------------------------------------------------------------------- tests */

test("scanChunk posts the body and the idempotency key, then parses the handle", async (t) => {
  const server = await startServer(t, (_request, _body, response) =>
    json(response, 202, RUN),
  );
  const client = gateway(server.baseUrl);

  const handle = await client.scanChunk(SCAN, "chunk-1:1");

  assert.deepEqual(handle, RUN);
  assert.equal(server.requests.length, 1);
  const sent = server.requests[0]!;
  assert.equal(sent.method, "POST");
  assert.equal(sent.url, "/v1/scan");
  assert.equal(sent.headers["idempotency-key"], "chunk-1:1");
  assert.equal(sent.headers.accept, "application/json");
  assert.equal(sent.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(sent.body), SCAN);
});

test("a bearer token is attached only when one is configured", async (t) => {
  const server = await startServer(t, (_request, _body, response) =>
    json(response, 200, HEALTH),
  );

  await gateway(server.baseUrl, { token: "s3cret" }).health();
  await gateway(server.baseUrl).health();

  assert.equal(server.requests[0]!.headers.authorization, "Bearer s3cret");
  assert.equal(server.requests[1]!.headers.authorization, undefined);
});

test("an invalid idempotency key never reaches the network", async (t) => {
  const server = await startServer(t, (_request, _body, response) =>
    json(response, 202, RUN),
  );

  await assert.rejects(() => gateway(server.baseUrl).scanChunk(SCAN, "not a key"));
  assert.equal(server.requests.length, 0);
});

test("a 4xx is a refusal, with the worker's own detail", async (t) => {
  const server = await startServer(t, (_request, _body, response) =>
    json(response, 409, { error: "chunk already dispatched" }),
  );

  await assert.rejects(
    () => gateway(server.baseUrl).scanChunk(SCAN, "chunk-1:1"),
    (error: unknown) =>
      error instanceof GatewayRejectedError &&
      error.status === 409 &&
      /chunk already dispatched/.test(error.message),
  );
});

test("a 429 and a 5xx are both 'not now', not refusals", async (t) => {
  let calls = 0;
  const server = await startServer(t, (_request, _body, response) => {
    calls += 1;
    if (calls === 1) json(response, 429, { error: "slow down" });
    else json(response, 503, { error: "worker is restarting" });
  });

  await assert.rejects(
    () => gateway(server.baseUrl).scanChunk(SCAN, "chunk-1:1"),
    (error: unknown) =>
      error instanceof GatewayUnavailableError && !(error instanceof GatewayRejectedError),
  );
  await assert.rejects(
    () => gateway(server.baseUrl).scanChunk(SCAN, "chunk-1:2"),
    (error: unknown) =>
      error instanceof GatewayUnavailableError && /503/.test(error.message),
  );
});

test("a malformed or empty 200 body is a contract failure, not a handle", async (t) => {
  let calls = 0;
  const server = await startServer(t, (_request, _body, response) => {
    calls += 1;
    if (calls === 1) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("this is not json");
    } else {
      response.writeHead(200);
      response.end();
    }
  });

  await assert.rejects(
    () => gateway(server.baseUrl).getRun("run-1"),
    (error: unknown) =>
      error instanceof GatewayUnavailableError && /non-JSON/.test(error.message),
  );
  await assert.rejects(
    () => gateway(server.baseUrl).getRun("run-2"),
    (error: unknown) =>
      error instanceof GatewayUnavailableError && /empty body/.test(error.message),
  );
});

test("a handle that fails the schema is rejected rather than trusted", async (t) => {
  const server = await startServer(t, (_request, _body, response) =>
    json(response, 200, { runId: "run-1", state: "finished" }),
  );

  await assert.rejects(() => gateway(server.baseUrl).getRun("run-1"), /run status response/);
});

test("a connection that never answers times out as unavailable", async (t) => {
  const server = await startServer(t, () => {
    // Deliberately never respond.
  });

  await assert.rejects(
    () => gateway(server.baseUrl, { requestTimeoutMs: 40 }).health(),
    (error: unknown) =>
      error instanceof GatewayUnavailableError && /timed out/.test(error.message),
  );
});

test("a refused connection is unavailable, not a rejection", async () => {
  // Bind a port, learn its number, then close it: talking to it now fails at
  // the transport layer, which is the case a dead Modal container produces.
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));

  const client = createHttpGateway({
    baseUrl: `http://127.0.0.1:${address.port}`,
    requestTimeoutMs: 1_000,
  });
  await assert.rejects(
    () => client.health(),
    (error: unknown) => error instanceof GatewayUnavailableError,
  );
});

test("getRun encodes the id into the path", async (t) => {
  const server = await startServer(t, (_request, _body, response) =>
    json(response, 200, RUN),
  );

  const handle = await gateway(server.baseUrl).getRun("run/with spaces");

  assert.equal(handle.runId, "run-1");
  assert.equal(server.requests[0]!.url, "/v1/runs/run%2Fwith%20spaces");
  assert.equal(server.requests[0]!.method, "GET");
});

test("getRunByChunk reads the by-chunk route and maps 404 to null", async (t) => {
  const server = await startServer(t, (request, _body, response) => {
    if (request.url === "/v1/runs/by-chunk/chunk-1") {
      json(response, 200, RUN);
      return;
    }
    json(response, 404, { error: "no run for this chunk" });
  });
  const client = gateway(server.baseUrl);

  const found = await client.getRunByChunk("chunk-1");
  assert.deepEqual(found, RUN);
  assert.equal(server.requests[0]!.url, "/v1/runs/by-chunk/chunk-1");

  // A 404 is a fact, not a transport failure: the recovery lookup must be able
  // to say "the worker has never heard of this chunk".
  assert.equal(await client.getRunByChunk("chunk-2"), null);
});

test("getRunByChunk refuses an empty id locally", async (t) => {
  const server = await startServer(t, (_request, _body, response) =>
    json(response, 200, RUN),
  );

  await assert.rejects(
    () => gateway(server.baseUrl).getRunByChunk("  "),
    (error: unknown) => error instanceof GatewayRejectedError && error.status === 400,
  );
  assert.equal(server.requests.length, 0);
});

test("an empty run id is refused locally", async (t) => {
  const server = await startServer(t, (_request, _body, response) =>
    json(response, 200, RUN),
  );

  await assert.rejects(
    () => gateway(server.baseUrl).getRun("   "),
    (error: unknown) => error instanceof GatewayRejectedError && error.status === 400,
  );
  await assert.rejects(
    () => gateway(server.baseUrl).cancelRun(""),
    (error: unknown) => error instanceof GatewayRejectedError,
  );
  assert.equal(server.requests.length, 0);
});

test("cancel accepts a 204 with no body", async (t) => {
  const server = await startServer(t, (_request, _body, response) => {
    response.writeHead(204);
    response.end();
  });

  await gateway(server.baseUrl).cancelRun("run-1");

  assert.equal(server.requests[0]!.method, "POST");
  assert.equal(server.requests[0]!.url, "/v1/runs/run-1/cancel");
});

test("health parses the optional identity fields", async (t) => {
  const server = await startServer(t, (_request, _body, response) =>
    json(response, 200, HEALTH),
  );

  const health = await gateway(server.baseUrl).health();

  assert.equal(health.buildId, "build-7");
  assert.equal(health.modelId, "whisper-small-int8");
  assert.equal(health.volumeWarm, true);
});

test("render refuses locally: rendering is not the worker's job", async (t) => {
  const server = await startServer(t, (_request, _body, response) =>
    json(response, 200, RUN),
  );

  await assert.rejects(
    () =>
      gateway(server.baseUrl).render(
        {
          sourceId: "source-1",
          candidateId: "candidate-1",
          startSec: 0,
          endSec: 30,
          width: 1080,
          height: 1920,
          captions: [],
        },
        "render-1:1",
      ),
    (error: unknown) => error instanceof GatewayRejectedError && error.status === 501,
  );
  assert.equal(server.requests.length, 0, "no dispatch for a local operation");
});

test("the constructor refuses an empty or non-http base URL", () => {
  assert.throws(() => createHttpGateway({ baseUrl: "   " }), GatewayUnavailableError);
  assert.throws(
    () => createHttpGateway({ baseUrl: "worker.example.com" }),
    GatewayUnavailableError,
  );
  assert.ok(DEFAULT_REQUEST_TIMEOUT_MS >= 5_000);
});
