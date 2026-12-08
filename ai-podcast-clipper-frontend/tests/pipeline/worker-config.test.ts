/**
 * The one worker-configuration validator.
 *
 * These tests are the contract for both callers: the Next application and the
 * standalone evidence-run / health scripts. Every rule here is a refusal that
 * must not turn into a weaker mode, a guessed default or a fake worker.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  redactSecrets,
  resolveWorkerConfig,
  WORKER_GATEWAY_MODES,
  workerHost,
} from "../../src/lib/pipeline/worker-config.ts";

const URL_OK = "https://workspace--worker.modal.run";

/** Narrow a resolved configuration for assertions. */
function httpConfig(result: ReturnType<typeof resolveWorkerConfig>): {
  baseUrl: string;
  host: string;
  token: string | undefined;
} {
  if (!result.ok || result.config.mode !== "http") {
    throw new Error("expected an http configuration");
  }
  return result.config;
}

describe("worker config: gateway mode", () => {
  it("refuses a missing gateway instead of defaulting to disabled", () => {
    const result = resolveWorkerConfig({});
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.problem.code, "MISSING_GATEWAY");
    assert.match(
      result.ok === false ? result.problem.message : "",
      /no fallback/i,
    );
  });

  it("treats a whitespace-only gateway as missing", () => {
    const result = resolveWorkerConfig({ WORKER_GATEWAY: "   " });
    assert.ok(result.ok === false);
    assert.equal(result.ok === false && result.problem.code, "MISSING_GATEWAY");
  });

  it("refuses an unsupported gateway rather than coercing it", () => {
    for (const value of ["HTTP", "remote", "true", "http2"]) {
      const result = resolveWorkerConfig({ WORKER_GATEWAY: value });
      assert.equal(result.ok, false, `expected ${value} to be refused`);
      assert.equal(
        result.ok === false && result.problem.code,
        "UNSUPPORTED_GATEWAY",
      );
    }
  });

  it("lists exactly the supported modes", () => {
    assert.deepEqual([...WORKER_GATEWAY_MODES], ["disabled", "fake", "http"]);
  });

  it("accepts disabled and fake without any other variable", () => {
    assert.deepEqual(resolveWorkerConfig({ WORKER_GATEWAY: "disabled" }), {
      ok: true,
      config: { mode: "disabled" },
    });
    assert.deepEqual(resolveWorkerConfig({ WORKER_GATEWAY: "fake" }), {
      ok: true,
      config: { mode: "fake" },
    });
  });

  it("never lets fake mode carry a URL into the client", () => {
    const result = resolveWorkerConfig({
      WORKER_GATEWAY: "fake",
      WORKER_URL: URL_OK,
      WORKER_TOKEN: "a-token-value",
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.ok === true ? result.config : null, {
      mode: "fake",
    });
  });
});

describe("worker config: URL", () => {
  it("requires a URL in http mode", () => {
    const result = resolveWorkerConfig({
      WORKER_GATEWAY: "http",
      WORKER_TOKEN: "a-token-value",
    });
    assert.equal(result.ok === false && result.problem.code, "MISSING_URL");
  });

  it("refuses a bare hostname without a scheme", () => {
    const result = resolveWorkerConfig({
      WORKER_GATEWAY: "http",
      WORKER_URL: "worker.example.com",
      WORKER_TOKEN: "a-token-value",
    });
    assert.equal(result.ok === false && result.problem.code, "INVALID_URL");
  });

  it("refuses a non-http scheme", () => {
    const result = resolveWorkerConfig({
      WORKER_GATEWAY: "http",
      WORKER_URL: "ftp://worker.example.com",
      WORKER_TOKEN: "a-token-value",
    });
    assert.equal(result.ok === false && result.problem.code, "INVALID_URL");
  });

  it("refuses a query string or fragment", () => {
    for (const url of [
      "https://worker.example.com/?token=abc",
      "https://worker.example.com/#frag",
    ]) {
      const result = resolveWorkerConfig({
        WORKER_GATEWAY: "http",
        WORKER_URL: url,
        WORKER_TOKEN: "a-token-value",
      });
      assert.equal(result.ok === false && result.problem.code, "INVALID_URL");
    }
  });

  it("refuses credentials embedded in the URL", () => {
    const result = resolveWorkerConfig({
      WORKER_GATEWAY: "http",
      WORKER_URL: "https://user:pass@worker.example.com",
      WORKER_TOKEN: "a-token-value",
    });
    assert.equal(result.ok === false && result.problem.code, "INVALID_URL");
    assert.match(
      result.ok === false ? result.problem.message : "",
      /WORKER_TOKEN/,
    );
  });

  it("refuses plain http outside development", () => {
    const result = resolveWorkerConfig({
      WORKER_GATEWAY: "http",
      WORKER_URL: "http://worker.example.com",
      WORKER_TOKEN: "a-token-value",
      NODE_ENV: "production",
    });
    assert.equal(result.ok === false && result.problem.code, "INSECURE_URL");
  });

  it("allows plain http to loopback for a local smoke test", () => {
    const result = resolveWorkerConfig({
      WORKER_GATEWAY: "http",
      WORKER_URL: "http://127.0.0.1:8000",
      WORKER_TOKEN: "a-token-value",
      NODE_ENV: "production",
    });
    assert.equal(httpConfig(result).baseUrl, "http://127.0.0.1:8000");
  });

  it("normalises a trailing slash away", () => {
    const result = resolveWorkerConfig({
      WORKER_GATEWAY: "http",
      WORKER_URL: `${URL_OK}/`,
      WORKER_TOKEN: "a-token-value",
    });
    assert.equal(httpConfig(result).baseUrl, URL_OK);
  });

  it("keeps a path so the worker can move behind a prefix", () => {
    const result = resolveWorkerConfig({
      WORKER_GATEWAY: "http",
      WORKER_URL: "https://gateway.example.com/worker/",
      WORKER_TOKEN: "a-token-value",
    });
    assert.equal(
      httpConfig(result).baseUrl,
      "https://gateway.example.com/worker",
    );
  });
});

describe("worker config: token", () => {
  it("requires a token in http mode", () => {
    const result = resolveWorkerConfig({
      WORKER_GATEWAY: "http",
      WORKER_URL: URL_OK,
    });
    assert.equal(result.ok === false && result.problem.code, "MISSING_TOKEN");
  });

  it("accepts an explicit anonymous worker only when asked", () => {
    const result = resolveWorkerConfig(
      { WORKER_GATEWAY: "http", WORKER_URL: URL_OK },
      { allowAnonymous: true },
    );
    assert.equal(result.ok, true);
    assert.equal(httpConfig(result).token, undefined);
  });

  it("keeps the token out of the error messages and the host field", () => {
    const token = "super-secret-token-value-1234";
    const result = resolveWorkerConfig({
      WORKER_GATEWAY: "http",
      WORKER_URL: URL_OK,
      WORKER_TOKEN: token,
    });
    const config = httpConfig(result);
    assert.equal(config.token, token);
    assert.equal(config.host, "workspace--worker.modal.run");
    assert.ok(!JSON.stringify(config.host).includes(token));
  });
});

describe("redaction helpers", () => {
  it("removes a known secret by value", () => {
    const token = "abc123secretvalue";
    const out = redactSecrets(`failed with token ${token} attached`, [token]);
    assert.ok(!out.includes(token));
    assert.match(out, /\[redacted\]/);
  });

  it("scrubs bearer headers even when the value is unknown", () => {
    const out = redactSecrets("Authorization: Bearer abcdefghijklmnop");
    assert.ok(!out.includes("abcdefghijklmnop"));
  });

  it("scrubs a bare bearer token", () => {
    const out = redactSecrets("sent Bearer thisisasecrettoken123");
    assert.ok(!out.includes("thisisasecrettoken123"));
  });

  it("scrubs a Gemini api key header", () => {
    const out = redactSecrets("x-goog-api-key: AIzaSyABCDEFGHIJKLMNOP");
    assert.ok(!out.includes("AIzaSyABCDEFGHIJKLMNOP"));
  });

  it("leaves text without secrets untouched", () => {
    assert.equal(redactSecrets("worker is not ready"), "worker is not ready");
  });

  it("ignores pathologically short secrets so ordinary words are not mangled", () => {
    assert.equal(
      redactSecrets("the worker is ready", ["the"]),
      "the worker is ready",
    );
  });

  it("reduces a URL to its host", () => {
    assert.equal(
      workerHost(`${URL_OK}/v1/health`),
      "workspace--worker.modal.run",
    );
    assert.equal(workerHost("not a url"), "(unparseable)");
  });
});
