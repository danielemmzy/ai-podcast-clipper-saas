import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { evaluateBillingConfig } from "../../src/lib/pipeline/billing-config.ts";

const complete = {
  enabled: true,
  secretKey: "sk_test_123",
  publishableKey: "pk_test_123",
  webhookSecret: "whsec_123",
  packs: {
    small: "price_small",
    medium: "price_medium",
    large: "price_large",
  },
};

describe("evaluateBillingConfig", () => {
  it("treats billing as inactive when the operator switch is off", () => {
    const status = evaluateBillingConfig({ enabled: false, packs: {} });
    assert.deepEqual(status, { enabled: false, active: false, problems: [] });
  });

  it("is active with complete test-mode configuration", () => {
    const status = evaluateBillingConfig(complete);
    assert.deepEqual(status, { enabled: true, active: true, problems: [] });
  });

  it("reports missing, placeholder, wrong-prefix and duplicate values without echoing them", () => {
    const status = evaluateBillingConfig({
      enabled: true,
      secretKey: "placeholder-key",
      publishableKey: "pk_bad_prefix",
      webhookSecret: "secret-value",
      packs: {
        small: "price_same",
        medium: "price_same",
        large: "",
      },
    });
    assert.equal(status.enabled, true);
    assert.equal(status.active, false);
    assert.ok(status.problems.some((line) => line.includes("STRIPE_SECRET_KEY")));
    assert.ok(
      status.problems.some((line) =>
        line.includes("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY must start with"),
      ),
    );
    assert.ok(status.problems.some((line) => line.includes("STRIPE_WEBHOOK_SECRET")));
    assert.ok(status.problems.some((line) => line.includes("STRIPE_LARGE_CREDIT_PACK is missing")));
    assert.ok(status.problems.some((line) => line.includes("share the same price id")));
    const joined = status.problems.join("\n");
    assert.doesNotMatch(joined, /placeholder-key/);
    assert.doesNotMatch(joined, /price_same/);
    assert.doesNotMatch(joined, /secret-value/);
  });

  it("accepts live-mode prefixes when the operator enables live billing", () => {
    const status = evaluateBillingConfig({
      ...complete,
      secretKey: "sk_live_123",
      publishableKey: "pk_live_123",
    });
    assert.equal(status.active, true);
  });
});
