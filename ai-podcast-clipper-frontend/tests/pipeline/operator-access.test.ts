/**
 * Operator-only registration.
 *
 * The default must be closed: a fresh deployment that forgets to set anything
 * gets no public account creation, and only an explicit environment edit opens
 * it.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SIGNUP_CLOSED_MESSAGE,
  codesMatch,
  evaluateSignupAttempt,
  resolveSignupPolicy,
} from "../../src/lib/pipeline/operator-access.ts";

describe("resolveSignupPolicy", () => {
  it("is closed when nothing is configured", () => {
    assert.deepEqual(resolveSignupPolicy({ enabled: false, code: undefined }), {
      open: false,
      code: null,
    });
  });

  it("treats an empty or whitespace code as unset", () => {
    for (const code of ["", "   ", "\t"]) {
      const policy = resolveSignupPolicy({ enabled: false, code });
      assert.equal(policy.open, false, `code ${JSON.stringify(code)}`);
    }
  });

  it("requires a code when one is configured", () => {
    const policy = resolveSignupPolicy({ enabled: false, code: "op-123456789" });
    assert.equal(policy.open, true);
    assert.equal(policy.code, "op-123456789");
  });

  it("opens signup only when the operator says so explicitly", () => {
    assert.deepEqual(resolveSignupPolicy({ enabled: true, code: undefined }), {
      open: true,
      code: null,
    });
  });
});

describe("evaluateSignupAttempt", () => {
  it("refuses everything on a closed installation, whatever the code", () => {
    const policy = resolveSignupPolicy({ enabled: false, code: undefined });
    for (const provided of [undefined, "", "anything"]) {
      const decision = evaluateSignupAttempt({
        policy,
        ...(provided === undefined ? {} : { providedCode: provided }),
      });
      assert.equal(decision.allow, false);
      assert.equal(decision.allow === false && decision.code, "SIGNUP_CLOSED");
      assert.equal(
        decision.allow === false && decision.message,
        SIGNUP_CLOSED_MESSAGE,
      );
    }
  });

  it("requires the code when one is configured", () => {
    const policy = resolveSignupPolicy({ enabled: false, code: "op-123456789" });
    const missing = evaluateSignupAttempt({ policy });
    assert.equal(missing.allow, false);
    assert.equal(missing.allow === false && missing.code, "INVITE_REQUIRED");
  });

  it("refuses a wrong code without echoing it", () => {
    const policy = resolveSignupPolicy({ enabled: false, code: "op-123456789" });
    const wrong = evaluateSignupAttempt({
      policy,
      providedCode: "op-000000000",
    });
    assert.equal(wrong.allow, false);
    assert.equal(wrong.allow === false && wrong.code, "INVITE_INVALID");
    assert.doesNotMatch(wrong.allow === false ? wrong.message : "", /op-000/);
  });

  it("accepts the exact code, trimmed", () => {
    const policy = resolveSignupPolicy({ enabled: false, code: "op-123456789" });
    assert.deepEqual(
      evaluateSignupAttempt({ policy, providedCode: "  op-123456789  " }),
      { allow: true },
    );
  });

  it("allows any attempt when signup is explicitly opened", () => {
    const policy = resolveSignupPolicy({ enabled: true, code: undefined });
    assert.deepEqual(evaluateSignupAttempt({ policy }), { allow: true });
  });
});

describe("codesMatch", () => {
  it("is false for an empty side", () => {
    assert.equal(codesMatch("", "op-123456789"), false);
    assert.equal(codesMatch("op-123456789", ""), false);
    assert.equal(codesMatch("", ""), false);
  });

  it("does not throw on different lengths", () => {
    assert.equal(codesMatch("a", "aaaaaaaaaaaaaaaaaaaaaaaaaaaa"), false);
  });

  it("matches only an exact value", () => {
    assert.equal(codesMatch("op-123456789", "op-123456789"), true);
    assert.equal(codesMatch("op-123456789", "op-123456788"), false);
    assert.equal(codesMatch("OP-123456789", "op-123456789"), false);
  });
});
