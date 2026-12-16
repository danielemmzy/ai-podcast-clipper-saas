/**
 * Structured, redacted operational logging.
 *
 * The pipeline spans a browser, a Next server, an Inngest runtime, a laptop
 * encoder and a remote GPU. When a source fails, the operator needs to know
 * *which* stage, *which* chunk and *which* run — without reading a log that
 * leaked a presigned URL, a bearer token or a connection string.
 *
 * Two rules:
 *
 *  - **One line per event, JSON.** Each record carries `at`, `level`, `event`
 *    and a flat field bag, so it can be grepped, tailed and shipped later
 *    without a parser.
 *  - **Redaction is structural, not a promise.** Every string value passes
 *    through `redactText` before it is emitted; error objects are reduced to
 *    `{name, message}` and redacted too. A tests pin the properties rather than
 *    trusting the next caller to remember.
 *
 * Pure: no clock, no console, no environment. `server/log.ts` owns the write.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

/** Field values are primitives only; anything else is stringified and redacted. */
export type LogValue = string | number | boolean | null | undefined;

export interface LogEvent {
  level: LogLevel;
  /** Stable, snake-free identifier, e.g. `chunk.completed`. */
  event: string;
  sourceId?: string | null;
  chunkId?: string | null;
  runId?: string | null;
  /** Extra context: stage, attempts, outcome codes, counts. */
  fields?: Record<string, LogValue>;
  error?: unknown;
}

export interface LogRecord {
  at: string;
  level: LogLevel;
  event: string;
  sourceId?: string;
  chunkId?: string;
  runId?: string;
  fields?: Record<string, LogValue>;
  error?: { name: string; message: string };
}

/* --------------------------------------------------------------- redaction */

/** Query strings, which is where a presigned URL keeps its signature. */
const QUERY_STRING = /\?[^\s"'<>]+/g;
/** `Authorization: Bearer …` or `Authorization: Basic …` headers. */
const AUTH_HEADER =
  /\b(authorization)\s*[:=]\s*(?:(?:bearer|basic)\s+)?[^\s,"'&}]+/gi;
/** A bare `Bearer <token>` fragment without a header name. */
const BEARER_TOKEN = /\b(bearer)\s+(?!\[redacted\])[^\s,"'&}]+/gi;
/** `x-goog-api-key: …`, `Client-ID: …`, `token=…`, `password=…`. */
const SECRET_PARAM =
  /\b(bearer|token|api[_-]?key|secret|password|signature|authorization|client-id|x-goog-api-key)\b\s*[:=]\s*[^\s,"'&}]+/gi;
/** Postgres/MySQL/Redis URLs with credentials. */
const CONNECTION_URL =
  /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^\s"'<>]+/gi;
/** AWS access key ids. */
const AWS_KEY = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
/** Long opaque blobs: hashes, JWTs, base64 signatures. */
const LONG_BLOB = /\b[A-Za-z0-9_\-+/=]{32,}\b/g;
/** Anything shaped like an email, in a log line nobody asked for it in. */
const EMAIL = /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/g;

export const REDACTED = "[redacted]";

/**
 * Strip values that must never reach a log line.
 *
 * Order matters: URLs are stripped of their query *and* their userinfo before
 * the generic blob rule can mangle a harmless path into an unreadable string.
 */
export function redactText(input: string): string {
  let text = input;
  text = text.replace(CONNECTION_URL, (match) => {
    const schemeEnd = match.indexOf("://") + 3;
    return `${match.slice(0, schemeEnd)}${REDACTED}`;
  });
  text = text.replace(QUERY_STRING, `?${REDACTED}`);
  text = text.replace(AUTH_HEADER, (match) => {
    const separator = match.includes("=") ? "=" : ":";
    return `${match.split(/[:=]/)[0] ?? "authorization"}${separator}${REDACTED}`;
  });
  text = text.replace(BEARER_TOKEN, `Bearer ${REDACTED}`);
  text = text.replace(SECRET_PARAM, (match) => {
    const separator = match.includes("=") ? "=" : ":";
    const head = match.split(/[:=]/)[0] ?? "secret";
    return `${head}${separator}${REDACTED}`;
  });
  text = text.replace(AWS_KEY, REDACTED);
  text = text.replace(LONG_BLOB, REDACTED);
  text = text.replace(EMAIL, REDACTED);
  return text;
}

/** Reduce an unknown thrown value to a redacted `{name, message}`. */
export function redactError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: redactText(error.message).slice(0, 500),
    };
  }
  if (typeof error === "string") {
    return { name: "Error", message: redactText(error).slice(0, 500) };
  }
  return { name: "Error", message: "non-error value was thrown" };
}

/* ------------------------------------------------------------------ record */

export function buildLogRecord(event: LogEvent, nowMs: number): LogRecord {
  const record: LogRecord = {
    at: new Date(nowMs).toISOString(),
    level: event.level,
    event: event.event,
  };

  if (typeof event.sourceId === "string" && event.sourceId !== "") {
    record.sourceId = redactText(event.sourceId);
  }
  if (typeof event.chunkId === "string" && event.chunkId !== "") {
    record.chunkId = redactText(event.chunkId);
  }
  if (typeof event.runId === "string" && event.runId !== "") {
    record.runId = redactText(event.runId);
  }

  if (event.fields !== undefined) {
    const fields: Record<string, LogValue> = {};
    for (const [key, value] of Object.entries(event.fields)) {
      fields[key] = typeof value === "string" ? redactText(value) : value;
    }
    record.fields = fields;
  }

  if (event.error !== undefined) {
    record.error = redactError(event.error);
  }

  return record;
}

/** The single serialisation point, so every sink writes the same shape. */
export function formatLogRecord(record: LogRecord): string {
  return JSON.stringify(record);
}

export interface Logger {
  debug(event: Omit<LogEvent, "level">): void;
  info(event: Omit<LogEvent, "level">): void;
  warn(event: Omit<LogEvent, "level">): void;
  error(event: Omit<LogEvent, "level">): void;
}

export type LogSink = (record: LogRecord) => void;

/**
 * Build a logger over an injected sink and clock.
 *
 * A sink that throws is swallowed: logging must never be able to fail a chunk
 * that has already been paid for.
 */
export function createLogger(options: {
  sink: LogSink;
  now?: () => number;
  /** Below this level nothing is emitted. Defaults to `info`. */
  minimumLevel?: LogLevel;
}): Logger {
  const now = options.now ?? (() => Date.now());
  const minimum = options.minimumLevel ?? "info";
  const rank: Record<LogLevel, number> = {
    debug: 10,
    info: 20,
    warn: 30,
    error: 40,
  };

  const emit = (event: LogEvent): void => {
    if (rank[event.level] < rank[minimum]) return;
    try {
      options.sink(buildLogRecord(event, now()));
    } catch {
      // Never load-bearing.
    }
  };

  return {
    debug: (event) => emit({ ...event, level: "debug" }),
    info: (event) => emit({ ...event, level: "info" }),
    warn: (event) => emit({ ...event, level: "warn" }),
    error: (event) => emit({ ...event, level: "error" }),
  };
}
