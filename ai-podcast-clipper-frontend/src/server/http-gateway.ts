/**
 * The production worker client (T-016).
 *
 * Every call is short. `scanChunk` POSTs a chunk and gets a run id back; the
 * Inngest workflow polls `getRun`. There is no request that lives as long as a
 * transcription — that is the whole point of the rewrite.
 *
 * Failure policy is deliberate:
 *
 *  - 4xx (except 429) means the worker refused the work: `GatewayRejectedError`.
 *    Retrying the same request would produce the same refusal.
 *  - 5xx, 429, timeouts and transport errors mean "not now":
 *    `GatewayUnavailableError`. The workflow owns retries and backoff.
 *  - A malformed body is also "not now": a worker that cannot honour the
 *    contract must not be interpreted charitably.
 *
 * The client never retries internally, never sleeps, and never assumes the
 * request succeeded because it got bytes back.
 */

import type { z } from "zod";

import {
  HealthSchema,
  IdempotencyKeySchema,
  ProbeRequestSchema,
  RunHandleSchema,
  ScanChunkRequestSchema,
  SourceMetaSchema,
} from "../lib/contracts.ts";
import type {
  Health,
  ProbeRequest,
  RenderRequest,
  RunHandle,
  ScanChunkRequest,
  SourceMeta,
} from "../lib/contracts.ts";
import { GatewayRejectedError, GatewayUnavailableError } from "./gateway.ts";
import type { WorkerGateway } from "./gateway.ts";
import { redactSecrets } from "../lib/pipeline/worker-config.ts";

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
/** Reading the body is separately bounded: a worker that sends headers then stalls must not hang a request. */
export const DEFAULT_BODY_TIMEOUT_MS = 5_000;

export interface HttpGatewayOptions {
  /** e.g. `https://workspace--worker.modal.run` */
  baseUrl: string;
  /** Bearer token for the worker's own auth, when it has one. */
  token?: string;
  requestTimeoutMs?: number;
  bodyTimeoutMs?: number;
  /** Injected by tests; defaults to global fetch. */
  fetchFn?: typeof fetch;
}

interface WorkerErrorBody {
  error?: unknown;
  detail?: unknown;
}

export class HttpWorkerGateway implements WorkerGateway {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;
  private readonly bodyTimeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: HttpGatewayOptions) {
    const base = options.baseUrl.trim().replace(/\/+$/, "");
    if (base === "") {
      throw new GatewayUnavailableError("worker base URL is empty");
    }
    if (!/^https?:\/\//.test(base)) {
      throw new GatewayUnavailableError(
        `worker base URL must be http(s): ${base}`,
      );
    }
    this.baseUrl = base;
    this.token = options.token;
    this.timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.bodyTimeoutMs = options.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async probe(request: ProbeRequest): Promise<SourceMeta> {
    const body = parseResponse<ProbeRequest>(
      ProbeRequestSchema,
      request,
      "probe request",
    );
    const payload = await this.call("POST", "/v1/probe", body);
    return parseResponse<SourceMeta>(
      SourceMetaSchema,
      payload,
      "probe response",
    );
  }

  async scanChunk(request: ScanChunkRequest, key: string): Promise<RunHandle> {
    const idempotencyKey = IdempotencyKeySchema.parse(key);
    const body = parseResponse<ScanChunkRequest>(
      ScanChunkRequestSchema,
      request,
      "scan request",
    );
    const payload = await this.call("POST", "/v1/scan", body, {
      "Idempotency-Key": idempotencyKey,
    });
    return parseResponse<RunHandle>(
      RunHandleSchema,
      payload,
      "scan dispatch response",
    );
  }

  async getRun(runId: string): Promise<RunHandle> {
    if (runId.trim() === "")
      throw new GatewayRejectedError(400, "empty run id");
    const payload = await this.call(
      "GET",
      `/v1/runs/${encodeURIComponent(runId)}`,
    );
    return parseResponse<RunHandle>(
      RunHandleSchema,
      payload,
      "run status response",
    );
  }

  /**
   * Read-only recovery lookup. A 404 is a fact ("no run for this chunk"), not a
   * transport failure, so it maps to null instead of throwing. Every other
   * failure keeps the normal "not now" meaning.
   */
  async getRunByChunk(chunkId: string): Promise<RunHandle | null> {
    if (chunkId.trim() === "") {
      throw new GatewayRejectedError(400, "empty chunk id");
    }
    const payload = await this.call(
      "GET",
      `/v1/runs/by-chunk/${encodeURIComponent(chunkId)}`,
      undefined,
      {},
      true,
    );
    if (payload === null) return null;
    return parseResponse<RunHandle>(
      RunHandleSchema,
      payload,
      "run lookup response",
    );
  }

  async cancelRun(runId: string): Promise<void> {
    if (runId.trim() === "")
      throw new GatewayRejectedError(400, "empty run id");
    await this.call("POST", `/v1/runs/${encodeURIComponent(runId)}/cancel`);
  }

  /**
   * Rendering is local (T-007). Saying so is better than pretending to dispatch
   * and failing later with an opaque 404.
   */
  async render(_request: RenderRequest, _key: string): Promise<RunHandle> {
    throw new GatewayRejectedError(
      501,
      "rendering is local; the worker only analyses media",
    );
  }

  async health(): Promise<Health> {
    const payload = await this.call("GET", "/v1/health");
    return parseResponse<Health>(HealthSchema, payload, "health response");
  }

  private async call(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
    notFoundIsNull = false,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      accept: "application/json",
      ...extraHeaders,
    };
    if (this.token !== undefined)
      headers.authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["content-type"] = "application/json";

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // A timeout is not a retry: it is a bounded request that failed.
        signal: AbortSignal.timeout(this.timeoutMs),
        cache: "no-store",
      });
    } catch (error) {
      throw new GatewayUnavailableError(
        `${method} ${path} did not complete: ${describeTransport(error)}`,
      );
    }

    if (response.status === 429) {
      throw new GatewayUnavailableError(
        `${method} ${path} was rate limited by the worker`,
      );
    }
    if (response.status === 404 && notFoundIsNull) return null;
    if (response.status >= 400 && response.status < 500) {
      throw new GatewayRejectedError(
        response.status,
        await readErrorDetail(response, this.bodyTimeoutMs),
      );
    }
    if (response.status >= 500) {
      throw new GatewayUnavailableError(
        `${method} ${path} returned ${response.status}: ${await readErrorDetail(response, this.bodyTimeoutMs)}`,
      );
    }
    if (response.status === 204) return null;

    // Headers arriving is not the response arriving: a stalled body is bounded
    // separately so one hung worker cannot hold a poll open forever.
    let text: string;
    try {
      text = await withTimeout(
        response.text().catch(() => ""),
        this.bodyTimeoutMs,
        `${method} ${path} response body`,
      );
    } catch (error) {
      throw new GatewayUnavailableError(
        `${method} ${path} did not complete: ${describeTransport(error)}`,
      );
    }
    if (text.trim() === "") {
      throw new GatewayUnavailableError(
        `${method} ${path} returned ${response.status} with an empty body`,
      );
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new GatewayUnavailableError(
        `${method} ${path} returned non-JSON: ${text.slice(0, 200)}`,
      );
    }
  }
}

export function createHttpGateway(options: HttpGatewayOptions): WorkerGateway {
  return new HttpWorkerGateway(options);
}

/**
 * `parseOrThrow` in `contracts.ts` is generic over the schema's *input*, so its
 * return type forgets the defaults that parsing applied. Response parsing needs
 * the output type: `progress` is filled in by the schema, not optional to the
 * caller. The caller names the output type; the message format matches
 * `parseOrThrow`.
 */
function parseResponse<T>(
  schema: z.ZodTypeAny,
  input: unknown,
  label: string,
): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    // A 200 that does not match the contract is a worker failure, not a bug in
    // the caller: the workflow retries it, and an operator sees "failed
    // validation" rather than an opaque Error.
    throw new GatewayUnavailableError(`${label} failed validation - ${issues}`);
  }
  return result.data as T;
}

/** Bound a promise that the platform gives no abort handle for. */
async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${ms} ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readErrorDetail(
  response: Response,
  bodyTimeoutMs = DEFAULT_BODY_TIMEOUT_MS,
): Promise<string> {
  const text = (
    await withTimeout(
      response.text().catch(() => ""),
      bodyTimeoutMs,
      `HTTP ${response.status} response body`,
    )
  ).trim();
  if (text === "") return `HTTP ${response.status}`;
  try {
    const parsed = JSON.parse(text) as WorkerErrorBody;
    const detail = parsed.error ?? parsed.detail;
    if (typeof detail === "string" && detail.trim() !== "") {
      // A worker that echoes the request must not put a token in our log.
      return redactSecrets(detail).slice(0, 300);
    }
  } catch {
    // Not JSON; fall through to the raw text.
  }
  return redactSecrets(text.slice(0, 300));
}

function describeTransport(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return "request timed out";
    }
    return error.message;
  }
  return String(error);
}
