import test from "node:test";
import assert from "node:assert/strict";

import {
  ConsentRequiredError,
  DiscoveryHttpError,
  DiscoveryTimeoutError,
  DiscoveryValidationError,
  GEMINI_API_BASE,
  GEMINI_DATA_USE_NOTICE,
  HARD_MAX_PER_CHUNK,
  MAX_CANDIDATES_PER_SOURCE,
  QuotaExhaustedError,
  SourceCapExceededError,
  assertGeminiConsent,
  assertSourceCap,
  buildDiscoveryPrompt,
  createDiscoveryClient,
  parseDiscoveryText,
  readUsageMetadata,
  redactProviderDetail,
  remainingSourceCapacity,
} from "../../src/lib/pipeline/discovery.ts";
import type {
  DiscoveryFetch,
  DiscoveryFetchResponse,
} from "../../src/lib/pipeline/discovery.ts";

const CONTEXT = {
  chunkId: "chunk-1",
  startSec: 600,
  endSec: 1_200,
  durationSec: 7_200,
  transcript: "[00:10:00] We shipped the pricing page and signups doubled.",
  minClipSec: 20,
  maxClipSec: 45,
  maxPerChunk: 3,
};

function candidate(
  startSec: number,
  confidence: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    startSec,
    endSec: startSec + 30,
    hook: `Hook at ${startSec}`,
    title: `Title at ${startSec}`,
    description: `What happened at ${startSec}`,
    category: "story",
    signals: {
      transcript: 0.6,
      audio: 0.5,
      visual: 0.4,
      chat: 0.3,
      modelConfidence: confidence,
    },
    confidence,
    evidence: { transcript: "quoted line" },
    ...overrides,
  };
}

function modelText(candidates: unknown[], notes?: string): string {
  return JSON.stringify({
    candidates,
    ...(notes === undefined ? {} : { notes }),
  });
}

function envelope(text: string): string {
  return JSON.stringify({
    candidates: [{ content: { parts: [{ text }] } }],
  });
}

interface FakeResponse {
  status?: number;
  body: string;
  headers?: Record<string, string>;
}

interface Harness {
  calls: {
    url: string;
    init: { method: string; headers: Record<string, string>; body: string };
  }[];
  fetchImpl: DiscoveryFetch;
}

function harness(responses: FakeResponse[]): Harness {
  const calls: Harness["calls"] = [];
  const fetchImpl: DiscoveryFetch = async (url, init) => {
    calls.push({ url, init });
    const index = Math.min(calls.length - 1, responses.length - 1);
    const next = responses[index];
    if (next === undefined) throw new Error("no fake response configured");
    const status = next.status ?? 200;
    const response: DiscoveryFetchResponse = {
      ok: status >= 200 && status < 300,
      status,
      text: async () => next.body,
      headers: {
        get: (name: string) => next.headers?.[name.toLowerCase()] ?? null,
      },
    };
    return response;
  };
  return { calls, fetchImpl };
}

/* ----------------------------------------------------------------- prompt */

test("the prompt carries the range, clip window, cap and global-timestamp rule", () => {
  const prompt = buildDiscoveryPrompt({
    ...CONTEXT,
    brief: "pricing strategy",
    category: "interview",
  });

  assert.match(prompt, /global seconds 600 to 1200/);
  assert.match(prompt, /between 20 and 45 seconds/);
  assert.match(prompt, /at most 3 candidates/i);
  assert.match(prompt, /GLOBAL timestamps/i);
  assert.match(prompt, /Operator brief: pricing strategy/);
  assert.match(prompt, /Category: interview/);
  assert.match(prompt, /pricing page and signups doubled/);
  assert.match(prompt, /Return only JSON/);
});

test("the prompt refuses a per-chunk cap above the product ceiling", () => {
  assert.throws(
    () =>
      buildDiscoveryPrompt({
        ...CONTEXT,
        maxPerChunk: HARD_MAX_PER_CHUNK + 1,
      }),
    RangeError,
  );
});

test("the data-use notice explains the free-tier trade-off", () => {
  assert.match(GEMINI_DATA_USE_NOTICE, /free tier/i);
  assert.match(GEMINI_DATA_USE_NOTICE, /No paid model/);
});

/* ------------------------------------------------------------------ parse */

test("fenced JSON is accepted and notes are preserved", () => {
  const parsed = parseDiscoveryText(
    "```json\n" +
      modelText([candidate(610, 0.8)], "one strong moment") +
      "\n```",
    CONTEXT,
  );

  assert.equal(parsed.candidates.length, 1);
  assert.equal(parsed.candidates[0]?.startSec, 610);
  assert.equal(parsed.notes, "one strong moment");
});

test("invalid JSON fails the chunk", () => {
  assert.throws(
    () => parseDiscoveryText("{not json", CONTEXT),
    DiscoveryValidationError,
  );
});

test("a schema violation fails the whole chunk, not one candidate", () => {
  const broken = candidate(610, 0.8);
  delete broken.title;

  assert.throws(
    () => parseDiscoveryText(modelText([candidate(650, 0.7), broken]), CONTEXT),
    (error: unknown) =>
      error instanceof DiscoveryValidationError &&
      error.issues.some((issue) => issue.includes("title")),
  );
});

test("null optional evidence text is treated as absent", () => {
  const withNulls = candidate(610, 0.8, {
    evidence: {
      transcript: "quoted line",
      audioNotes: null,
      visualNotes: null,
      chatNotes: null,
      uncertainty: null,
    },
  });
  const parsed = parseDiscoveryText(
    JSON.stringify({ candidates: [withNulls], notes: null }),
    CONTEXT,
  );
  assert.equal(parsed.candidates.length, 1);
  assert.equal(parsed.candidates[0]?.evidence?.transcript, "quoted line");
  assert.equal(parsed.candidates[0]?.evidence?.uncertainty, undefined);
  assert.equal(parsed.notes, undefined);
});

test("null required fields still fail the chunk", () => {
  const withNullTitle = candidate(610, 0.8, { title: null });
  assert.throws(
    () => parseDiscoveryText(modelText([withNullTitle]), CONTEXT),
    (error: unknown) =>
      error instanceof DiscoveryValidationError &&
      error.issues.some((issue) => issue.includes("title")),
  );
});

test("a candidate outside the chunk fails the chunk", () => {
  assert.throws(
    () => parseDiscoveryText(modelText([candidate(500, 0.9)]), CONTEXT),
    (error: unknown) =>
      error instanceof DiscoveryValidationError &&
      error.issues.some((issue) => issue.includes("outside the chunk")),
  );
});

test("more than three candidates are capped deterministically", () => {
  const parsed = parseDiscoveryText(
    modelText([
      candidate(610, 0.5),
      candidate(650, 0.9),
      candidate(690, 0.7),
      candidate(730, 0.8),
      candidate(770, 0.6),
    ]),
    CONTEXT,
  );

  assert.deepEqual(
    parsed.candidates.map((item) => item.startSec),
    [650, 730, 690],
  );
  assert.deepEqual(
    parsed.dropped.map((item) => item.startSec),
    [610, 770],
    "dropped candidates keep input order for the audit trail",
  );
});

test("an empty response is not a successful empty chunk", () => {
  assert.throws(
    () => parseDiscoveryText("   ", CONTEXT),
    DiscoveryValidationError,
  );
});

/* ----------------------------------------------------------------- client */

test("a successful call uses one model, a header key and the JSON mode", async () => {
  const fake = harness([{ body: envelope(modelText([candidate(610, 0.8)])) }]);
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
  });

  const outcome = await client.discover(CONTEXT);

  assert.equal(fake.calls.length, 1);
  assert.equal(outcome.candidates.length, 1);
  assert.equal(outcome.model, "gemini-3-flash-preview");
  assert.equal(outcome.chunkId, "chunk-1");

  const call = fake.calls[0];
  assert.ok(call);
  assert.equal(
    call.url,
    `${GEMINI_API_BASE}/models/gemini-3-flash-preview:generateContent`,
  );
  assert.equal(call.init.headers["x-goog-api-key"], "test-key");
  assert.ok(!call.url.includes("test-key"), "the key never appears in the URL");
  assert.equal(call.init.method, "POST");
  assert.match(call.init.body, /responseMimeType/);
});

test("429 latches the client: the next call makes no request", async () => {
  const fake = harness([
    { status: 429, body: "quota", headers: { "retry-after": "42" } },
  ]);
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
  });

  await assert.rejects(
    () => client.discover(CONTEXT),
    (error: unknown) =>
      error instanceof QuotaExhaustedError && error.retryAfterSec === 42,
  );
  assert.equal(client.exhausted, true);
  assert.equal(client.retryAfterSec, 42);

  await assert.rejects(() => client.discover(CONTEXT), QuotaExhaustedError);
  assert.equal(fake.calls.length, 1, "exhaustion must not trigger a call");
});

test("RESOURCE_EXHAUSTED in a non-429 body also pauses the client", async () => {
  const fake = harness([
    {
      status: 403,
      body: '{"error":{"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"30s"}]}}',
    },
  ]);
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
  });

  await assert.rejects(
    () => client.discover(CONTEXT),
    (error: unknown) =>
      error instanceof QuotaExhaustedError && error.retryAfterSec === 30,
  );
  assert.equal(client.exhausted, true);
});

test("a server error does not latch, so a later chunk may still try", async () => {
  const fake = harness([
    { status: 500, body: "internal error" },
    { body: envelope(modelText([candidate(610, 0.8)])) },
  ]);
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
  });

  await assert.rejects(
    () => client.discover(CONTEXT),
    (error: unknown) =>
      error instanceof DiscoveryHttpError && error.status === 500,
  );
  assert.equal(client.exhausted, false);

  const outcome = await client.discover(CONTEXT);
  assert.equal(outcome.candidates.length, 1);
  assert.equal(fake.calls.length, 2);
});

test("an unknown model is reported, never silently replaced", async () => {
  const fake = harness([{ status: 404, body: "model not found" }]);
  const client = createDiscoveryClient({
    apiKey: "test-key",
    model: "gemini-does-not-exist",
    fetchImpl: fake.fetchImpl,
  });

  await assert.rejects(() => client.discover(CONTEXT), DiscoveryHttpError);
  assert.equal(fake.calls.length, 1, "there is no fallback model");
  assert.equal(client.model, "gemini-does-not-exist");
});

test("an envelope without usable text is a validation failure", async () => {
  const fake = harness([
    { body: JSON.stringify({ candidates: [{ content: { parts: [] } }] }) },
  ]);
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
  });

  await assert.rejects(
    () => client.discover(CONTEXT),
    DiscoveryValidationError,
  );
});

test("a blocked prompt is reported with the reason", async () => {
  const fake = harness([
    {
      body: JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }),
    },
  ]);
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
  });

  await assert.rejects(
    () => client.discover(CONTEXT),
    (error: unknown) =>
      error instanceof DiscoveryValidationError &&
      error.issues.some((issue) => issue.includes("SAFETY")),
  );
});

test("an empty API key is refused at construction", () => {
  assert.throws(
    () =>
      createDiscoveryClient({
        apiKey: "   ",
        fetchImpl: harness([{ body: "{}" }]).fetchImpl,
      }),
    /API key/,
  );
});

/* ------------------------------------------------------------ gates/caps */

test("consent is a gate, not a default", () => {
  assert.throws(() => assertGeminiConsent(false), ConsentRequiredError);
  assert.doesNotThrow(() => assertGeminiConsent(true));
});

test("the per-source cap is enforced before an insert", () => {
  assert.doesNotThrow(() => assertSourceCap(MAX_CANDIDATES_PER_SOURCE - 1, 1));
  assert.throws(
    () => assertSourceCap(MAX_CANDIDATES_PER_SOURCE, 1),
    SourceCapExceededError,
  );
  assert.throws(
    () => assertSourceCap(MAX_CANDIDATES_PER_SOURCE - 1, 2),
    SourceCapExceededError,
  );
  assert.equal(remainingSourceCapacity(MAX_CANDIDATES_PER_SOURCE - 3), 3);
  assert.equal(remainingSourceCapacity(MAX_CANDIDATES_PER_SOURCE + 1), 0);
});

/* ----------------------------------------------------------------- usage */

function envelopeWithUsage(
  text: string,
  usageMetadata: Record<string, unknown>,
): string {
  return JSON.stringify({
    candidates: [{ content: { parts: [{ text }] } }],
    usageMetadata,
  });
}

test("readUsageMetadata takes the provider's own figures", () => {
  assert.deepEqual(
    readUsageMetadata(
      envelopeWithUsage("{}", {
        promptTokenCount: 1_200,
        candidatesTokenCount: 180,
        totalTokenCount: 1_380,
      }),
    ),
    { promptTokens: 1_200, candidateTokens: 180, totalTokens: 1_380 },
  );
});

test("readUsageMetadata sums when only the parts are reported", () => {
  assert.deepEqual(
    readUsageMetadata(
      envelopeWithUsage("{}", { promptTokenCount: 10, candidatesTokenCount: 5 }),
    ),
    { promptTokens: 10, candidateTokens: 5, totalTokens: 15 },
  );
});

test("readUsageMetadata reports nothing rather than inventing zeros", () => {
  assert.equal(readUsageMetadata("not json"), null);
  assert.equal(readUsageMetadata(JSON.stringify({ candidates: [] })), null);
  assert.equal(readUsageMetadata(envelopeWithUsage("{}", {})), null);
  assert.equal(
    readUsageMetadata(envelopeWithUsage("{}", { promptTokenCount: "many" })),
    null,
  );
  assert.equal(
    readUsageMetadata(envelopeWithUsage("{}", { promptTokenCount: -5 })),
    null,
  );
});

test("a successful call reports usage once, with the model and chunk", async () => {
  const fake = harness([
    {
      body: envelopeWithUsage(modelText([candidate(610, 0.8)]), {
        promptTokenCount: 900,
        candidatesTokenCount: 120,
        totalTokenCount: 1_020,
      }),
    },
  ]);
  const seen: unknown[] = [];
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
    onUsage: (usage) => {
      seen.push(usage);
    },
  });

  const outcome = await client.discover(CONTEXT);

  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    model: "gemini-3-flash-preview",
    chunkId: "chunk-1",
    promptTokens: 900,
    candidateTokens: 120,
    totalTokens: 1_020,
  });
  assert.deepEqual(outcome.usage, seen[0]);
});

test("no usage block means no accounting call and no invented usage", async () => {
  const fake = harness([{ body: envelope(modelText([candidate(610, 0.8)])) }]);
  const seen: unknown[] = [];
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
    onUsage: (usage) => {
      seen.push(usage);
    },
  });

  const outcome = await client.discover(CONTEXT);
  assert.equal(seen.length, 0);
  assert.equal(outcome.usage, undefined);
});

test("a recorder that throws never fails a successful call", async () => {
  const fake = harness([
    {
      body: envelopeWithUsage(modelText([candidate(610, 0.8)]), {
        promptTokenCount: 10,
        candidatesTokenCount: 2,
      }),
    },
  ]);
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
    onUsage: () => {
      throw new Error("the ledger is down");
    },
  });

  const outcome = await client.discover(CONTEXT);
  assert.equal(outcome.candidates.length, 1);
});

test("a billed response that fails validation is still recorded once", async () => {
  // The provider answered and billed tokens; the text did not match the
  // contract. The request happened, so the ledger must keep it even though the
  // draft is refused — otherwise a retry silently doubles real consumption.
  const fake = harness([
    {
      body: envelopeWithUsage("this is not the JSON contract", {
        promptTokenCount: 700,
        candidatesTokenCount: 40,
        totalTokenCount: 740,
      }),
    },
  ]);
  const seen: unknown[] = [];
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
    onUsage: (usage) => {
      seen.push(usage);
    },
  });

  await assert.rejects(() => client.discover(CONTEXT), DiscoveryValidationError);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    model: "gemini-3-flash-preview",
    chunkId: "chunk-1",
    promptTokens: 700,
    candidateTokens: 40,
    totalTokens: 740,
  });
});

test("a quota refusal records no usage: the call was not billed", async () => {
  const fake = harness([
    { status: 429, body: "quota", headers: { "retry-after": "9" } },
  ]);
  const seen: unknown[] = [];
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
    onUsage: (usage) => {
      seen.push(usage);
    },
  });

  await assert.rejects(() => client.discover(CONTEXT), QuotaExhaustedError);
  assert.equal(seen.length, 0);
});

/* ---------------------------------------------------- contract hardening */

test("the provider error detail redacts the API key and credential shapes", async () => {
  const secret = "AIzaSySyntheticKeyValue1234567890";
  const fake = harness([
    {
      status: 403,
      body: `denied for x-goog-api-key=${secret}; Bearer topsecret123 api_key=other`,
    },
  ]);
  const client = createDiscoveryClient({
    apiKey: secret,
    fetchImpl: fake.fetchImpl,
  });

  await assert.rejects(
    () => client.discover(CONTEXT),
    (error: unknown) => {
      if (!(error instanceof DiscoveryHttpError)) return false;
      assert.equal(error.detail.includes(secret), false);
      assert.equal(error.detail.includes("other"), false);
      assert.match(error.detail, /\[redacted\]/);
      return true;
    },
  );
  assert.equal(redactProviderDetail(`key=${secret}`, "").includes(secret), false);
});

test("a timed-out request aborts and throws a typed error without retrying", async () => {
  let calls = 0;
  const fetchImpl: DiscoveryFetch = (_url, init) => {
    calls += 1;
    return new Promise<DiscoveryFetchResponse>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        reject(new Error("aborted"));
      });
    });
  };
  const client = createDiscoveryClient({
    apiKey: "test-key",
    timeoutMs: 20,
    fetchImpl,
  });

  await assert.rejects(
    () => client.discover(CONTEXT),
    (error: unknown) =>
      error instanceof DiscoveryTimeoutError && error.timeoutMs === 20,
  );
  assert.equal(calls, 1, "a timeout is not retried automatically");
});

test("a server error makes exactly one request, not an automatic retry", async () => {
  const fake = harness([{ status: 503, body: "provider outage" }]);
  const client = createDiscoveryClient({
    apiKey: "test-key",
    fetchImpl: fake.fetchImpl,
  });

  await assert.rejects(() => client.discover(CONTEXT), DiscoveryHttpError);
  assert.equal(fake.calls.length, 1);
});

test("a configured model id is honored and an unsafe id is refused", async () => {
  const fake = harness([{ body: envelope(modelText([candidate(610, 0.8)])) }]);
  const client = createDiscoveryClient({
    apiKey: "test-key",
    model: "gemini-3-flash-preview",
    fetchImpl: fake.fetchImpl,
  });
  await client.discover(CONTEXT);
  assert.equal(fake.calls[0]?.url, `${GEMINI_API_BASE}/models/gemini-3-flash-preview:generateContent`);
  assert.throws(
    () =>
      createDiscoveryClient({
        apiKey: "test-key",
        model: "../paid-model",
        fetchImpl: fake.fetchImpl,
      }),
    /model id/,
  );
});

test("a key with whitespace is refused at construction", () => {
  assert.throws(
    () =>
      createDiscoveryClient({
        apiKey: "test key",
        fetchImpl: harness([{ body: "{}" }]).fetchImpl,
      }),
    /whitespace/,
  );
});
