import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  parseDraftChunkEventData,
  parseFinalizeSourceEventData,
  parseInngestTestEventData,
  parseScanChunkEventData,
  parseScanSourceEventData,
} from "../../src/inngest/event-schemas.ts";

const ROOT = resolve(import.meta.dirname, "../..");

function source(relativePath: string): string {
  return readFileSync(resolve(ROOT, relativePath), "utf8");
}

/* ---------------------------------------------------------- event schemas */

test("event payload contracts accept only the expected ids", () => {
  assert.deepEqual(parseScanSourceEventData({ sourceId: "source-1" }), {
    sourceId: "source-1",
  });
  assert.deepEqual(parseDraftChunkEventData({ chunkId: "chunk-1" }), {
    chunkId: "chunk-1",
  });
  assert.deepEqual(
    parseFinalizeSourceEventData({ sourceId: "source-1" }),
    { sourceId: "source-1" },
  );
  assert.deepEqual(parseScanChunkEventData({ chunkId: "chunk-1" }), {
    chunkId: "chunk-1",
  });
  assert.deepEqual(
    parseScanChunkEventData({ chunkId: "chunk-1", approvalId: "approval-1" }),
    { chunkId: "chunk-1", approvalId: "approval-1" },
  );
  assert.deepEqual(
    parseScanChunkEventData({ chunkId: "chunk-1", approvalId: "" }),
    { chunkId: "chunk-1" },
  );
});

test("malformed event payloads are refused before any work starts", () => {
  for (const data of [undefined, null, {}, { sourceId: "" }, { sourceId: 1 }]) {
    assert.throws(() => parseScanSourceEventData(data), /sourceId/);
    assert.throws(() => parseDraftChunkEventData(data), /chunkId/);
    assert.throws(() => parseFinalizeSourceEventData(data), /sourceId/);
    assert.throws(() => parseScanChunkEventData(data), /chunkId/);
  }
});

/* ------------------------------------------------------ function contract */

function assertFunctionContract(
  file: string,
  expected: {
    id: string;
    event: string;
    retries: number;
    parser: string;
  },
): void {
  const text = source(file);
  assert.match(text, new RegExp(`id:\\s*"${expected.id}"`));
  assert.match(text, new RegExp(`event:\\s*"${expected.event}"`));
  assert.match(text, new RegExp(`retries:\\s*${expected.retries}`));
  assert.match(text, /concurrency:\s*\{\s*limit:\s*1\s*\}/);
  assert.ok(
    text.includes(`import { ${expected.parser} } from "./event-schemas"`),
    `${file} must parse event data with ${expected.parser}`,
  );
  assert.ok(
    text.includes(`${expected.parser}(event.data)`),
    `${file} must call ${expected.parser} on event.data`,
  );
}

test("all durable functions declare bounded retries, serial concurrency and validated payloads", () => {
  assertFunctionContract("src/inngest/scan-source.ts", {
    id: "scan-source",
    event: "scan/source.requested",
    retries: 2,
    parser: "parseScanSourceEventData",
  });
  assertFunctionContract("src/inngest/scan-chunk.ts", {
    id: "scan-chunk",
    event: "scan/chunk.requested",
    retries: 2,
    parser: "parseScanChunkEventData",
  });
  assertFunctionContract("src/inngest/draft-chunk.ts", {
    id: "draft-chunk",
    event: "candidates/draft.requested",
    retries: 1,
    parser: "parseDraftChunkEventData",
  });
  assertFunctionContract("src/inngest/finalize-source.ts", {
    id: "finalize-source",
    event: "candidates/finalize.requested",
    retries: 1,
    parser: "parseFinalizeSourceEventData",
  });
});

test("the reconcile cron is bounded and deliberately emits no dedupe id", () => {
  const text = source("src/inngest/reconcile-chunks.ts");
  assert.match(text, /id:\s*"reconcile-chunks"/);
  assert.match(text, /cron:\s*"\*\/5 \* \* \* \*"/);
  assert.match(text, /retries:\s*1/);
  assert.match(text, /concurrency:\s*\{\s*limit:\s*1\s*\}/);
  assert.match(text, /requeue` is the compare-and-set/);
  const send = /inngest\.send\(\{[\s\S]*?\}\);/.exec(text)?.[0] ?? "";
  assert.ok(send.includes('name: "scan/chunk.requested"'));
  assert.equal(/\bid:/.test(send), false, "a repeated send id could swallow a requeue");
});

test("the scan-chunk dispatch gate receives balance freshness and the project ceiling", () => {
  const text = source("src/inngest/scan-chunk.ts");
  assert.ok(text.includes("dashboardBalanceObservedAt"));
  assert.ok(text.includes("MODAL_DASHBOARD_BALANCE_OBSERVED_AT"));
  assert.ok(text.includes("projectCeilingUsd"));
  assert.ok(text.includes("MODAL_PROJECT_CEILING_USD"));
  assert.ok(text.includes("createModalDispatchGate({"));
  assert.ok(text.includes("createPrismaBudgetLock(db)"));
});

test("the Inngest route serves every workflow and the client uses one stable app id", () => {
  const route = source("src/app/api/inngest/route.ts");
  for (const fn of [
    "inngestCloudTest",
    "processVideo",
    "scanSource",
    "scanChunk",
    "draftChunk",
    "finalizeSource",
    "reconcileChunks",
  ]) {
    assert.ok(route.includes(fn), `route must serve ${fn}`);
  }
  assert.ok(route.includes('from "inngest/next"'));
  assert.ok(route.includes("serve({"));

  const client = source("src/inngest/client.ts");
  assert.match(client, /id:\s*"ai-podcast-clipper-frontend"/);
});

test("the cloud test workflow is side-effect-free, bounded and validates its payload", () => {
  const text = source("src/inngest/cloud-test.ts");
  assert.match(text, /id:\s*"inngest-cloud-test"/);
  assert.match(text, /event:\s*"system\/inngest.test.requested"/);
  assert.match(text, /retries:\s*0/);
  assert.ok(text.includes("parseInngestTestEventData(event.data)"));
  assert.equal(/db\.|s3Client|inngest\.send|fetch\(/.test(text), false);
  assert.deepEqual(parseInngestTestEventData({ requestId: "cloud-test-1" }), {
    requestId: "cloud-test-1",
  });
  for (const data of [undefined, null, {}, { requestId: "x" }, { requestId: "bad id!" }]) {
    assert.throws(() => parseInngestTestEventData(data), /requestId/);
  }
});

test("the legacy blocking workflow refuses to run when the v2 pipeline is enabled", () => {
  const text = source("src/inngest/functions.ts");
  assert.ok(text.includes("if (env.FEATURE_SOURCE_V2)"));
  assert.ok(text.includes('skipped: "feature-source-v2"'));
});
