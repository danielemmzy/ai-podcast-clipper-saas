/**
 * Structured logging and redaction.
 *
 * These tests are the reason a log line is safe to keep: every rule below is a
 * value that must never be written, checked against the redactor rather than
 * against a reviewer's memory.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  REDACTED,
  buildLogRecord,
  createLogger,
  formatLogRecord,
  redactError,
  redactText,
} from "../../src/lib/pipeline/log.ts";
import type { LogRecord } from "../../src/lib/pipeline/log.ts";

const FIXED_NOW = Date.parse("2026-12-09T09:13:29.416Z");

describe("redactText: credentials", () => {
  it("strips a presigned URL's query, which is where the signature lives", () => {
    const url =
      "https://s3.us-east-005.backblazeb2.com/bucket/key.mp4?X-Amz-Signature=abc123&X-Amz-Credential=xyz";
    const redacted = redactText(url);
    assert.match(redacted, /^https:\/\/s3\.us-east-005\.backblazeb2\.com\/bucket\/key\.mp4\?/);
    assert.doesNotMatch(redacted, /abc123|X-Amz-Credential/);
    assert.ok(redacted.includes(REDACTED));
  });

  it("removes a connection string's userinfo", () => {
    const redacted = redactText(
      "could not connect: postgresql://neondb_owner:secretpass@ep-x.neon.tech/neondb",
    );
    assert.doesNotMatch(redacted, /neondb_owner/);
    assert.doesNotMatch(redacted, /secretpass/);
    assert.match(redacted, /postgresql:\/\/\[redacted\]/);
  });

  it("redacts bearer tokens and api-key style parameters", () => {
    for (const line of [
      "authorization: Bearer abcdef123456",
      "x-goog-api-key: AIzaSyABCDEF123456",
      "Client-ID: abc1234def",
      "token=supersecret",
      "api_key=supersecret",
      "password=hunter2",
    ]) {
      const redacted = redactText(line);
      assert.ok(redacted.includes(REDACTED), line);
      assert.doesNotMatch(redacted, /supersecret|hunter2|AIzaSy|abcdef123456/, line);
    }
  });

  it("redacts AWS access key ids", () => {
    const redacted = redactText("key AKIAIOSFODNN7EXAMPLE used");
    assert.doesNotMatch(redacted, /AKIA/);
    assert.ok(redacted.includes(REDACTED));
  });

  it("redacts long opaque blobs (hashes, JWTs, signatures)", () => {
    const sha = "3225f6e639cc42e8713ecff6390529fefc456e69a79ff240568a159d0209a829";
    assert.doesNotMatch(redactText(`hash ${sha}`), /3225f6e6/);
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc";
    assert.doesNotMatch(redactText(`jwt ${jwt}`), /eyJhbGci/);
  });

  it("redacts email addresses", () => {
    const redacted = redactText("owner is daniel@example.com");
    assert.doesNotMatch(redacted, /daniel@example\.com/);
  });

  it("leaves ordinary operational text readable", () => {
    const line = "chunk-first60 completed in 7.185 s with 195 words";
    assert.equal(redactText(line), line);
    assert.equal(redactText("outcome=completed"), "outcome=completed");
    assert.equal(redactText("chunk id chunk-first60"), "chunk id chunk-first60");
  });
});

describe("redactError", () => {
  it("keeps the name and a redacted message", () => {
    const error = new TypeError("failed to GET https://x/y?sig=abc123");
    assert.deepEqual(redactError(error), {
      name: "TypeError",
      message: "failed to GET https://x/y?[redacted]",
    });
  });

  it("handles a thrown string and a thrown non-error", () => {
    assert.deepEqual(redactError("token=abc"), {
      name: "Error",
      message: "token=[redacted]",
    });
    assert.deepEqual(redactError(42), {
      name: "Error",
      message: "non-error value was thrown",
    });
  });

  it("truncates a very long message", () => {
    const long = "x".repeat(5_000);
    assert.ok(redactError(new Error(long)).message.length <= 500);
  });
});

describe("buildLogRecord", () => {
  it("produces one flat, JSON-serialisable record with ids", () => {
    const record = buildLogRecord(
      {
        level: "warn",
        event: "chunk.failed",
        sourceId: "source-1",
        chunkId: "chunk-2",
        runId: "run-3",
        fields: { outcome: "failed", polls: 4, measuredUsd: 0.0039 },
        error: new Error("boom"),
      },
      FIXED_NOW,
    );

    assert.equal(record.at, "2026-12-09T09:13:29.416Z");
    assert.equal(record.level, "warn");
    assert.equal(record.event, "chunk.failed");
    assert.equal(record.sourceId, "source-1");
    assert.equal(record.chunkId, "chunk-2");
    assert.equal(record.runId, "run-3");
    assert.deepEqual(record.fields, {
      outcome: "failed",
      polls: 4,
      measuredUsd: 0.0039,
    });
    assert.deepEqual(record.error, { name: "Error", message: "boom" });

    const parsed = JSON.parse(formatLogRecord(record)) as LogRecord;
    assert.equal(parsed.event, "chunk.failed");
  });

  it("redacts string fields and ids", () => {
    const record = buildLogRecord(
      {
        level: "info",
        event: "chunk.completed",
        chunkId: "chunk?a=b",
        fields: { note: "see https://x/y?X-Amz-Signature=deadbeef" },
      },
      FIXED_NOW,
    );
    assert.doesNotMatch(JSON.stringify(record), /deadbeef|b\b/);
    assert.ok(JSON.stringify(record).includes(REDACTED));
  });

  it("omits empty ids rather than writing empty strings", () => {
    const record = buildLogRecord(
      { level: "info", event: "scan.started", chunkId: "", sourceId: null },
      FIXED_NOW,
    );
    assert.equal("chunkId" in record, false);
    assert.equal("sourceId" in record, false);
  });
});

describe("createLogger", () => {
  it("respects the minimum level", () => {
    const seen: LogRecord[] = [];
    const logger = createLogger({
      sink: (record) => seen.push(record),
      now: () => FIXED_NOW,
      minimumLevel: "warn",
    });
    logger.debug({ event: "a" });
    logger.info({ event: "b" });
    logger.warn({ event: "c" });
    logger.error({ event: "d" });
    assert.deepEqual(
      seen.map((record) => record.event),
      ["c", "d"],
    );
  });

  it("never throws when the sink fails", () => {
    const logger = createLogger({
      sink: () => {
        throw new Error("sink exploded");
      },
      now: () => FIXED_NOW,
    });
    assert.doesNotThrow(() => logger.error({ event: "chunk.failed" }));
  });
});
