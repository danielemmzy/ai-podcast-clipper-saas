/**
 * Gemini discovery client (T-022), free tier only.
 *
 * The model proposes moments; it never decides what is stored. This module is
 * the boundary: one request shape, one response schema, one model, and a hard
 * stop when the free quota is exhausted. There is deliberately **no fallback
 * list** — a 404 or a quota error is reported, never routed to a paid model.
 *
 * Network access is injected (`DiscoveryFetch`) so the whole client, including
 * the "no call after exhaustion" latch, is testable offline. The real call is
 * blocked on an operator-supplied API key and the O-06 approval.
 */

import { DiscoveryResponseSchema } from "../contracts.ts";
import type { CandidateDraft } from "../contracts.ts";
import { capPerChunk } from "./ranking.ts";

/** The only model this client will call. Changing it is an operator decision. */
export const GEMINI_FREE_MODEL = "gemini-3-flash-preview";
export const GEMINI_API_BASE =
  "https://generativelanguage.googleapis.com/v1beta";

/** Product caps. Per-chunk is hard; per-source is enforced transactionally. */
export const HARD_MAX_PER_CHUNK = 3;
export const MAX_CANDIDATES_PER_SOURCE = 40;

/** Shown before the first call; consent is a prerequisite, not a checkbox. */
export const GEMINI_DATA_USE_NOTICE =
  "Transcript excerpts from this chunk are sent to Google's Gemini API on the " +
  "free tier to propose clip moments. Free-tier inputs may be used to improve " +
  "Google products. Nothing is sent until you accept this notice. No paid model " +
  "is ever substituted if the free quota runs out.";

/** A long chunk's transcript still fits comfortably; refuse to balloon it. */
export const MAX_TRANSCRIPT_CHARS = 30_000;

/** One request cannot hang forever; the caller can lower this per client. */
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 60_000;

export class ConsentRequiredError extends Error {
  constructor() {
    super(
      "Gemini discovery requires explicit acceptance of the data-use notice before the first call.",
    );
    this.name = "ConsentRequiredError";
  }
}

export class QuotaExhaustedError extends Error {
  readonly retryAfterSec: number | null;

  constructor(retryAfterSec: number | null) {
    super(
      "Gemini free-tier quota is exhausted. Processing is paused; no paid model " +
        "will be substituted." +
        (retryAfterSec === null
          ? " Wait for the quota to reset."
          : ` Retry after about ${retryAfterSec} s, or wait for the quota to reset.`),
    );
    this.name = "QuotaExhaustedError";
    this.retryAfterSec = retryAfterSec;
  }
}

export class DiscoveryTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(
      `Gemini request timed out after ${timeoutMs} ms. No automatic retry was made.`,
    );
    this.name = "DiscoveryTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/** Remove the API key and common credential shapes from provider error text. */
export function redactProviderDetail(text: string, apiKey: string): string {
  let redacted = text;
  if (apiKey.trim() !== "") {
    redacted = redacted.split(apiKey).join("[redacted]");
  }
  redacted = redacted.replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, "[redacted]");
  redacted = redacted.replace(
    /\b(x-goog-api-key|api[_-]?key|key)\b\s*[:=]\s*[^\s,"'&}]+/gi,
    (_match, head: string) => `${head}=[redacted]`,
  );
  redacted = redacted.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]");
  return redacted;
}

export class DiscoveryHttpError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(`Gemini request failed (HTTP ${status}): ${detail}`);
    this.name = "DiscoveryHttpError";
    this.status = status;
    this.detail = detail;
  }
}

export class DiscoveryValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Gemini response did not match the contract: ${issues.join("; ")}`);
    this.name = "DiscoveryValidationError";
    this.issues = issues;
  }
}

export class SourceCapExceededError extends Error {
  readonly existing: number;
  readonly incoming: number;
  readonly max: number;

  constructor(existing: number, incoming: number, max: number) {
    super(
      `Source already has ${existing} candidates; adding ${incoming} would exceed the ${max} cap.`,
    );
    this.name = "SourceCapExceededError";
    this.existing = existing;
    this.incoming = incoming;
    this.max = max;
  }
}

/* --------------------------------------------------------------- transport */

export interface DiscoveryFetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  headers?: { get(name: string): string | null };
}

export type DiscoveryFetch = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<DiscoveryFetchResponse>;

/* ----------------------------------------------------------------- context */

export interface DiscoveryContext {
  chunkId: string;
  /** Global seconds, matching the transcript. */
  startSec: number;
  endSec: number;
  durationSec: number;
  /** Transcript for this chunk, with timestamps. */
  transcript: string;
  brief?: string;
  category?: string;
  minClipSec: number;
  maxClipSec: number;
  maxPerChunk?: number;
  signal?: AbortSignal;
}

export interface DiscoveryOutcome {
  chunkId: string;
  model: string;
  candidates: CandidateDraft[];
  notes?: string;
  /** Valid candidates beyond the per-chunk cap, kept for the audit trail. */
  dropped: CandidateDraft[];
  /** Token usage the provider reported for this call, when it reported any. */
  usage?: DiscoveryUsage;
}

/**
 * What Gemini reported consuming for one call.
 *
 * Free-tier spend is $0, but the *usage* is what tells an operator how close the
 * daily quota is and what a 7 h source actually costs in requests. Token counts
 * are the provider's own figures, never an estimate of ours.
 */
export interface DiscoveryUsage {
  model: string;
  chunkId: string;
  promptTokens: number;
  candidateTokens: number;
  totalTokens: number;
}

export interface DiscoveryClientOptions {
  apiKey: string;
  /** Defaults to the single free-tier model; no fallback exists. */
  model?: string;
  /** Per-request timeout; defaults to 60 s. */
  timeoutMs?: number;
  fetchImpl: DiscoveryFetch;
  /**
   * Called once per successful response with the provider's own usage figures.
   * A recorder that throws is ignored: accounting must never fail a draft that
   * has already been paid for.
   */
  onUsage?: (usage: DiscoveryUsage) => void | Promise<void>;
}

export interface DiscoveryClient {
  readonly model: string;
  readonly exhausted: boolean;
  readonly retryAfterSec: number | null;
  discover(context: DiscoveryContext): Promise<DiscoveryOutcome>;
}

/* ----------------------------------------------------------------- consent */

export function assertGeminiConsent(consented: boolean): void {
  if (!consented) throw new ConsentRequiredError();
}

/* ------------------------------------------------------------------- caps */

export function assertSourceCap(
  existing: number,
  incoming: number,
  max = MAX_CANDIDATES_PER_SOURCE,
): void {
  if (!Number.isInteger(existing) || existing < 0) {
    throw new RangeError(`existing must be an integer >= 0, got ${existing}`);
  }
  if (!Number.isInteger(incoming) || incoming < 0) {
    throw new RangeError(`incoming must be an integer >= 0, got ${incoming}`);
  }
  if (!Number.isInteger(max) || max < 1) {
    throw new RangeError(`max must be an integer >= 1, got ${max}`);
  }
  if (existing + incoming > max) {
    throw new SourceCapExceededError(existing, incoming, max);
  }
}

export function remainingSourceCapacity(
  existing: number,
  max = MAX_CANDIDATES_PER_SOURCE,
): number {
  if (!Number.isInteger(existing) || existing < 0) {
    throw new RangeError(`existing must be an integer >= 0, got ${existing}`);
  }
  return Math.max(0, max - existing);
}

/* ----------------------------------------------------------------- prompt */

function assertContext(context: DiscoveryContext): number {
  if (context.chunkId.trim() === "") {
    throw new RangeError("chunkId is empty");
  }
  if (
    !Number.isFinite(context.startSec) ||
    !Number.isFinite(context.endSec) ||
    context.endSec <= context.startSec
  ) {
    throw new RangeError("chunk range must be finite with end > start");
  }
  if (
    !Number.isFinite(context.durationSec) ||
    context.durationSec < context.endSec
  ) {
    throw new RangeError("durationSec must cover the chunk end");
  }
  if (context.minClipSec <= 0 || context.maxClipSec < context.minClipSec) {
    throw new RangeError("clip window must be positive with max >= min");
  }
  const maxPerChunk = context.maxPerChunk ?? HARD_MAX_PER_CHUNK;
  if (
    !Number.isInteger(maxPerChunk) ||
    maxPerChunk < 1 ||
    maxPerChunk > HARD_MAX_PER_CHUNK
  ) {
    throw new RangeError(
      `maxPerChunk must be an integer in [1, ${HARD_MAX_PER_CHUNK}], got ${maxPerChunk}`,
    );
  }
  return maxPerChunk;
}

export function buildDiscoveryPrompt(context: DiscoveryContext): string {
  const maxPerChunk = assertContext(context);

  let transcript = context.transcript.trim();
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    transcript =
      transcript.slice(0, MAX_TRANSCRIPT_CHARS) +
      "\n[transcript truncated at the chunk boundary]";
  }

  const briefLine =
    context.brief !== undefined && context.brief.trim() !== ""
      ? `Operator brief: ${context.brief.trim()}`
      : "Operator brief: none. Prefer self-contained, surprising or useful moments.";
  const categoryLine =
    context.category !== undefined && context.category.trim() !== ""
      ? `Category: ${context.category.trim()}`
      : "Category: any.";

  return [
    "You are selecting short vertical clips from one chunk of a longer recording.",
    "",
    `Chunk: global seconds ${context.startSec} to ${context.endSec} of a ${context.durationSec} s source.`,
    briefLine,
    categoryLine,
    `Clip length: between ${context.minClipSec} and ${context.maxClipSec} seconds.`,
    `Return at most ${maxPerChunk} candidates. Returning fewer, or none, is acceptable.`,
    "",
    "Rules:",
    "- Use GLOBAL timestamps measured from the start of the source, not from the chunk.",
    "- Every clip must start and end inside the chunk range above.",
    "- A clip must work without setup: a complete story, question and answer, claim,",
    "  punchline, reaction or self-contained explanation.",
    "- Do not invent quotes, timestamps or events. Use only the transcript.",
    "- Signals are evidence, not proof: a loud moment alone is not a good clip.",
    "",
    "Return only JSON, with this shape:",
    '{"candidates":[{"startSec":number,"endSec":number,"hook":string,',
    '"title":string,"description":string,"category":string,',
    '"signals":{"transcript":0..1,"audio":0..1,"visual":0..1,',
    '"chat":0..1,"modelConfidence":0..1},"confidence":0..1,',
    '"evidence":{"transcript":string,"audioNotes":string,',
    '"visualNotes":string,"chatNotes":string,"uncertainty":string}}],"notes":string}',
    "",
    "Transcript with global timestamps:",
    transcript,
  ].join("\n");
}

/* ------------------------------------------------------------------ parse */

function stripCodeFence(text: string): string {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}

function decodeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DiscoveryValidationError(["response was not valid JSON"]);
  }
}

/**
 * Validate the model's JSON and apply the per-chunk cap.
 *
 * Any structural problem rejects the whole chunk: a partially trusted response
 * is how a hallucinated timestamp reaches the database. Candidates outside the
 * chunk (beyond ±2 s) are also refused rather than clamped, because that means
 * the model ignored its range.
 */
export function parseDiscoveryText(
  text: string,
  context: Pick<DiscoveryContext, "startSec" | "endSec" | "maxPerChunk">,
): { candidates: CandidateDraft[]; notes?: string; dropped: CandidateDraft[] } {
  const raw = stripCodeFence(text);
  if (raw === "") {
    throw new DiscoveryValidationError(["response was empty"]);
  }

  const parsed = DiscoveryResponseSchema.safeParse(decodeJson(raw));
  if (!parsed.success) {
    throw new DiscoveryValidationError(
      parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      ),
    );
  }

  const maxPerChunk = context.maxPerChunk ?? HARD_MAX_PER_CHUNK;
  if (
    !Number.isInteger(maxPerChunk) ||
    maxPerChunk < 1 ||
    maxPerChunk > HARD_MAX_PER_CHUNK
  ) {
    throw new RangeError(
      `maxPerChunk must be an integer in [1, ${HARD_MAX_PER_CHUNK}], got ${maxPerChunk}`,
    );
  }

  const tolerance = 2;
  const outside = parsed.data.candidates
    .filter(
      (candidate) =>
        candidate.startSec < context.startSec - tolerance ||
        candidate.endSec > context.endSec + tolerance,
    )
    .map(
      (candidate) =>
        `candidate ${candidate.startSec}-${candidate.endSec} is outside the chunk ${context.startSec}-${context.endSec}`,
    );
  if (outside.length > 0) {
    throw new DiscoveryValidationError(outside);
  }

  const scored = parsed.data.candidates.map((candidate) => ({
    ...candidate,
    score: candidate.confidence,
  }));
  const kept = capPerChunk(scored, maxPerChunk);
  const keptSet = new Set(kept);

  const clean = kept.map(({ score, ...candidate }) => {
    void score;
    return candidate;
  });
  const dropped = scored
    .filter((candidate) => !keptSet.has(candidate))
    .map(({ score, ...candidate }) => {
      void score;
      return candidate;
    });

  return {
    candidates: clean,
    dropped,
    ...(parsed.data.notes === undefined ? {} : { notes: parsed.data.notes }),
  };
}

/* ----------------------------------------------------------------- client */

function readRetryAfter(
  response: DiscoveryFetchResponse,
  body: string,
): number | null {
  const header = response.headers?.get("retry-after");
  if (header !== null && header !== undefined) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  }
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  if (match !== null) {
    const seconds = Number(match[1]);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  }
  return null;
}

function looksLikeQuota(status: number, body: string): boolean {
  return (
    status === 429 ||
    /RESOURCE_EXHAUSTED|quota exceeded|exceeded your current quota/i.test(body)
  );
}

function extractModelText(body: string): string {
  let payload: unknown;
  try {
    payload = JSON.parse(body) as unknown;
  } catch {
    throw new DiscoveryValidationError(["Gemini returned a non-JSON envelope"]);
  }

  if (typeof payload !== "object" || payload === null) {
    throw new DiscoveryValidationError([
      "Gemini returned an unexpected envelope",
    ]);
  }

  const record = payload as {
    promptFeedback?: { blockReason?: unknown };
    candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>;
  };

  if (typeof record.promptFeedback?.blockReason === "string") {
    throw new DiscoveryValidationError([
      `prompt was blocked: ${record.promptFeedback.blockReason}`,
    ]);
  }

  const first = record.candidates?.[0];
  const parts = first?.content?.parts ?? [];
  const text = parts
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("")
    .trim();

  if (text === "") {
    throw new DiscoveryValidationError(["Gemini returned no text"]);
  }
  return text;
}

/**
 * Read `usageMetadata` from a generateContent envelope.
 *
 * Tolerant by design: an absent or malformed block yields `null` rather than
 * failing a response whose candidates are otherwise valid. The counts are only
 * ever taken from the provider; nothing here estimates.
 */
export function readUsageMetadata(
  body: string,
): { promptTokens: number; candidateTokens: number; totalTokens: number } | null {
  let payload: unknown;
  try {
    payload = JSON.parse(body) as unknown;
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null) return null;
  const metadata = (payload as { usageMetadata?: unknown }).usageMetadata;
  if (typeof metadata !== "object" || metadata === null) return null;

  const record = metadata as {
    promptTokenCount?: unknown;
    candidatesTokenCount?: unknown;
    totalTokenCount?: unknown;
  };
  const count = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.round(value)
      : 0;

  const promptTokens = count(record.promptTokenCount);
  const candidateTokens = count(record.candidatesTokenCount);
  const reportedTotal = count(record.totalTokenCount);
  const totalTokens = reportedTotal > 0 ? reportedTotal : promptTokens + candidateTokens;

  if (promptTokens === 0 && candidateTokens === 0 && totalTokens === 0) {
    return null;
  }
  return { promptTokens, candidateTokens, totalTokens };
}

export function createDiscoveryClient(
  options: DiscoveryClientOptions,
): DiscoveryClient {
  const apiKey = options.apiKey.trim();
  if (apiKey === "") {
    throw new Error(
      "A Gemini API key is required; no unauthenticated fallback exists.",
    );
  }
  if (/[\s\u0000-\u001f\u007f]/.test(apiKey)) {
    throw new Error(
      "A Gemini API key must not contain whitespace or control characters.",
    );
  }
  const model = options.model ?? GEMINI_FREE_MODEL;
  if (model.trim() === "") {
    throw new Error("The Gemini model id is empty.");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,100}$/.test(model)) {
    throw new Error(
      "The Gemini model id must contain only letters, digits, dots, underscores or hyphens.",
    );
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `timeoutMs must be a finite number > 0, got ${timeoutMs}`,
    );
  }

  let exhausted = false;
  let retryAfterSec: number | null = null;

  return {
    model,

    get exhausted() {
      return exhausted;
    },

    get retryAfterSec() {
      return retryAfterSec;
    },

    async discover(context: DiscoveryContext): Promise<DiscoveryOutcome> {
      if (exhausted) {
        // The latch is the point: no network call is made after exhaustion.
        throw new QuotaExhaustedError(retryAfterSec);
      }

      const prompt = buildDiscoveryPrompt(context);
      const body = JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: "application/json",
        },
      });

      const controller = new AbortController();
      let timedOut = false;
      const forwardAbort = () => controller.abort();
      if (context.signal !== undefined) {
        if (context.signal.aborted) controller.abort();
        else context.signal.addEventListener("abort", forwardAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      let response;
      try {
        response = await options.fetchImpl(
          `${GEMINI_API_BASE}/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              // Header, not a query parameter: keys do not belong in URLs/logs.
              "x-goog-api-key": apiKey,
            },
            body,
            signal: controller.signal,
          },
        );
      } catch (error) {
        if (timedOut) throw new DiscoveryTimeoutError(timeoutMs);
        throw error;
      } finally {
        clearTimeout(timer);
        context.signal?.removeEventListener("abort", forwardAbort);
      }

      const responseBody = await response.text();

      if (looksLikeQuota(response.status, responseBody)) {
        exhausted = true;
        retryAfterSec = readRetryAfter(response, responseBody);
        throw new QuotaExhaustedError(retryAfterSec);
      }

      if (!response.ok) {
        throw new DiscoveryHttpError(
          response.status,
          redactProviderDetail(
            responseBody.slice(0, 500) || "no response body",
            apiKey,
          ),
        );
      }

      // Usage is recorded as soon as the provider answered — before the text is
      // validated, because a response that fails the contract still consumed
      // tokens and a retry would spend them again. A recorder failure is
      // swallowed: the call already happened and accounting must never fail a
      // draft.
      const tokens = readUsageMetadata(responseBody);
      const usage: DiscoveryUsage | undefined =
        tokens === null
          ? undefined
          : {
              model,
              chunkId: context.chunkId,
              promptTokens: tokens.promptTokens,
              candidateTokens: tokens.candidateTokens,
              totalTokens: tokens.totalTokens,
            };
      if (usage !== undefined && options.onUsage !== undefined) {
        try {
          await options.onUsage(usage);
        } catch {
          // Accounting is observable, never load-bearing.
        }
      }

      const parsed = parseDiscoveryText(
        extractModelText(responseBody),
        context,
      );

      return {
        chunkId: context.chunkId,
        model,
        candidates: parsed.candidates,
        dropped: parsed.dropped,
        ...(parsed.notes === undefined ? {} : { notes: parsed.notes }),
        ...(usage === undefined ? {} : { usage }),
      };
    },
  };
}
