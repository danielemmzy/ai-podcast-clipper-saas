/**
 * Direct Stripe webhook route tests.
 *
 * Uses the official Stripe SDK to generate and verify a real test signature.
 * No network request is made: session retrieval and credit application are
 * injected. The database-backed idempotency path is covered separately by the
 * real PostgreSQL integration test.
 */

import assert from "node:assert/strict";
import test from "node:test";

import Stripe from "stripe";

import { handleStripeWebhook } from "../../src/server/stripe-webhook-route.ts";
import { creditsForPrice } from "../../src/server/stripe-webhook.ts";
import type {
  ApplyCheckoutCreditInput,
  ApplyCheckoutCreditResult,
} from "../../src/server/stripe-webhook.ts";

const secret = "whsec_test_route_secret";
const stripe = new Stripe("sk_test_route_only", { apiVersion: "2025-04-30.basil" });
const packs = {
  small: "price_small",
  medium: "price_medium",
  large: "price_large",
};

function checkoutEvent(overrides: {
  id?: string;
  type?: string;
  paymentStatus?: string;
  customer?: string | null;
} = {}): Stripe.Event {
  const id = overrides.id ?? "evt_paid_1";
  const customer =
    overrides.customer === undefined ? "cus_owner" : overrides.customer;
  return {
    id,
    object: "event",
    api_version: "2025-04-30.basil",
    created: 1_800_000_000,
    data: {
      object: {
        id: `cs_${id}`,
        object: "checkout.session",
        payment_status: overrides.paymentStatus ?? "paid",
        customer,
      },
    },
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: overrides.type ?? "checkout.session.completed",
  } as unknown as Stripe.Event;
}

function signedRequest(event: Stripe.Event, options: { signature?: string } = {}) {
  const payload = JSON.stringify(event);
  const signature =
    options.signature ??
    stripe.webhooks.generateTestHeaderString({ payload, secret });
  return new Request("http://localhost/api/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": signature },
    body: payload,
  });
}

function deps(overrides: Partial<Parameters<typeof handleStripeWebhook>[1]> = {}) {
  const calls: ApplyCheckoutCreditInput[] = [];
  const retrieved: string[] = [];
  const errors: string[] = [];
  const base = {
    webhookSecret: secret,
    constructEvent: (payload: string | Buffer, signature: string, key: string) =>
      stripe.webhooks.constructEvent(payload, signature, key),
    retrieveSession: async (sessionId: string) => {
      retrieved.push(sessionId);
      return { line_items: { data: [{ price: { id: packs.medium } }] } };
    },
    applyCredit: async (input: ApplyCheckoutCreditInput) => {
      calls.push(input);
      return { applied: true, duplicate: false, credits: 150 } as const;
    },
    packs,
    logError: (message: string) => {
      errors.push(message);
    },
    ...overrides,
  };
  return { base, calls, retrieved, errors };
}

test("a valid paid checkout applies credits once with the server price", async () => {
  const { base, calls, retrieved } = deps();
  const response = await handleStripeWebhook(signedRequest(checkoutEvent()), base);

  assert.equal(response.status, 200);
  assert.deepEqual(retrieved, ["cs_evt_paid_1"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.eventId, "evt_paid_1");
  assert.equal(calls[0]?.customerId, "cus_owner");
  assert.equal(calls[0]?.priceId, packs.medium);
  assert.deepEqual(calls[0]?.packs, packs);
});

test("an invalid or missing signature is rejected without credits", async () => {
  const invalid = deps();
  const bad = await handleStripeWebhook(
    signedRequest(checkoutEvent(), { signature: "t=1,v1=deadbeef" }),
    invalid.base,
  );
  assert.equal(bad.status, 400);
  assert.equal(invalid.calls.length, 0);

  const missing = deps();
  const payload = JSON.stringify(checkoutEvent());
  const noHeader = new Request("http://localhost/api/webhooks/stripe", {
    method: "POST",
    body: payload,
  });
  const rejected = await handleStripeWebhook(noHeader, missing.base);
  assert.equal(rejected.status, 400);
  assert.equal(missing.calls.length, 0);
});

test("an unpaid checkout is acknowledged but grants no credits", async () => {
  const { base, calls, retrieved } = deps();
  const response = await handleStripeWebhook(
    signedRequest(checkoutEvent({ paymentStatus: "unpaid" })),
    base,
  );
  assert.equal(response.status, 200);
  assert.equal(retrieved.length, 0);
  assert.equal(calls.length, 0);
});

test("unrelated event types are acknowledged without credits", async () => {
  const { base, calls, retrieved } = deps();
  const response = await handleStripeWebhook(
    signedRequest(checkoutEvent({ type: "customer.created" })),
    base,
  );
  assert.equal(response.status, 200);
  assert.equal(retrieved.length, 0);
  assert.equal(calls.length, 0);
});

test("a checkout without a customer id grants no credits", async () => {
  const { base, calls, retrieved } = deps();
  const response = await handleStripeWebhook(
    signedRequest(checkoutEvent({ customer: null })),
    base,
  );
  assert.equal(response.status, 200);
  assert.equal(retrieved.length, 0);
  assert.equal(calls.length, 0);
});

test("an unknown price grants no credits and is not trusted from the client", async () => {
  let credits = 10;
  const seen: string[] = [];
  const { base } = deps({
    retrieveSession: async () => ({
      line_items: { data: [{ price: { id: "price_unknown" } }] },
    }),
    applyCredit: async (input) => {
      seen.push(input.priceId ?? "none");
      const amount = creditsForPrice(input.priceId, input.packs);
      if (amount === 0) {
        return { applied: false, duplicate: false, credits: 0 };
      }
      credits += amount;
      return { applied: true, duplicate: false, credits: amount };
    },
  });
  const response = await handleStripeWebhook(signedRequest(checkoutEvent()), base);
  assert.equal(response.status, 200);
  assert.deepEqual(seen, ["price_unknown"]);
  assert.equal(credits, 10);
});

test("an unknown customer or database failure returns 500 so Stripe can retry", async () => {
  const { base, errors } = deps({
    applyCredit: async () => {
      throw new Error("customer not found");
    },
  });
  const response = await handleStripeWebhook(signedRequest(checkoutEvent()), base);
  assert.equal(response.status, 500);
  assert.equal(errors.length, 1);
});

test("session retrieval failure returns 500 and applies no credits", async () => {
  const calls: ApplyCheckoutCreditInput[] = [];
  const { base } = deps({
    retrieveSession: async () => {
      throw new Error("stripe unavailable");
    },
    applyCredit: async (input) => {
      calls.push(input);
      return { applied: true, duplicate: false, credits: 150 } as const;
    },
  });
  const response = await handleStripeWebhook(signedRequest(checkoutEvent()), base);
  assert.equal(response.status, 500);
  assert.equal(calls.length, 0);
});

test("an async payment success applies credits once, while failure and refund events do not", async () => {
  const asyncPaid = deps();
  const paidResponse = await handleStripeWebhook(
    signedRequest(
      checkoutEvent({
        id: "evt_async",
        type: "checkout.session.async_payment_succeeded",
      }),
    ),
    asyncPaid.base,
  );
  assert.equal(paidResponse.status, 200);
  assert.equal(asyncPaid.calls.length, 1);
  assert.equal(asyncPaid.calls[0]?.eventId, "evt_async");

  for (const type of [
    "checkout.session.async_payment_failed",
    "charge.refunded",
    "charge.dispute.created",
  ]) {
    const ignored = deps();
    const response = await handleStripeWebhook(
      signedRequest(checkoutEvent({ id: `evt_${type}`, type })),
      ignored.base,
    );
    assert.equal(response.status, 200);
    assert.equal(ignored.calls.length, 0);
  }
});

test("a checkout with multiple line items grants no credits", async () => {
  const { base, calls, errors } = deps({
    retrieveSession: async () => ({
      line_items: {
        data: [
          { price: { id: packs.medium } },
          { price: { id: packs.large } },
        ],
      },
    }),
  });
  const response = await handleStripeWebhook(signedRequest(checkoutEvent()), base);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 0);
  assert.equal(errors.length, 1);
});

test("a retry after a failed credit transaction applies the credit once", async () => {
  const event = checkoutEvent({ id: "evt_retry" });
  const store = new Set<string>();
  let credits = 0;
  let failFirst = true;
  const { base } = deps({
    applyCredit: async (input): Promise<ApplyCheckoutCreditResult> => {
      if (failFirst) {
        failFirst = false;
        throw new Error("customer not found");
      }
      if (store.has(input.eventId)) {
        return { applied: false, duplicate: true, credits: 0 };
      }
      store.add(input.eventId);
      credits += creditsForPrice(input.priceId, input.packs);
      return { applied: true, duplicate: false, credits: 150 };
    },
  });

  const first = await handleStripeWebhook(signedRequest(event), base);
  const second = await handleStripeWebhook(signedRequest(event), base);
  assert.equal(first.status, 500);
  assert.equal(second.status, 200);
  assert.equal(credits, 150);
});

test("the same event delivered twice keeps the event id stable for idempotency", async () => {
  const event = checkoutEvent({ id: "evt_duplicate" });
  const applied = new Set<string>();
  let credits = 0;
  const store = new Map<string, number>();
  const { base } = deps({
    applyCredit: async (input): Promise<ApplyCheckoutCreditResult> => {
      if (store.has(input.eventId)) {
        return { applied: false, duplicate: true, credits: 0 };
      }
      const amount = creditsForPrice(input.priceId, input.packs);
      store.set(input.eventId, amount);
      credits += amount;
      applied.add(input.eventId);
      return { applied: true, duplicate: false, credits: amount };
    },
  });

  const [first, second] = await Promise.all([
    handleStripeWebhook(signedRequest(event), base),
    handleStripeWebhook(signedRequest(event), base),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(applied.size, 1);
  assert.equal(credits, 150);
});
