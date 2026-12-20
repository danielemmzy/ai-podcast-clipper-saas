/**
 * Stripe webhook route logic with injected dependencies.
 *
 * The Next.js route supplies the real Stripe client, the database-backed
 * credit operation and the configured price ids. Tests supply the same
 * handler with a real Stripe test-mode instance for signature verification and
 * an in-memory credit spy, so the HTTP contract is exercised without a
 * network call or a transaction.
 */

import type Stripe from "stripe";

import type {
  ApplyCheckoutCreditInput,
  ApplyCheckoutCreditResult,
  CreditPackPrices,
} from "./stripe-webhook.ts";

export interface RetrievableCheckoutSession {
  line_items?: {
    data: Array<{ price?: { id?: string | null } | null }>;
  } | null;
}

export interface StripeWebhookRouteDeps {
  webhookSecret: string;
  constructEvent: (
    payload: string | Buffer,
    signature: string,
    secret: string,
  ) => Stripe.Event;
  retrieveSession: (sessionId: string) => Promise<RetrievableCheckoutSession>;
  applyCredit: (input: ApplyCheckoutCreditInput) => Promise<ApplyCheckoutCreditResult>;
  packs: CreditPackPrices;
  logError?: (message: string, error: unknown) => void;
}

export async function handleStripeWebhook(
  request: Request,
  deps: StripeWebhookRouteDeps,
): Promise<Response> {
  try {
    const body = await request.text();
    const signature = request.headers.get("stripe-signature") ?? "";

    let event: Stripe.Event;
    try {
      event = deps.constructEvent(body, signature, deps.webhookSecret);
    } catch (error) {
      deps.logError?.("Webhook signature verification failed", error);
      return new Response("Webhook signature verification failed", {
        status: 400,
      });
    }

    // Refunds and disputes never grant credits. They are acknowledged so
    // Stripe stops retrying; any credit correction is a manual operator action
    // recorded in the deployment policy.
    if (
      event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded"
    ) {
      const session = event.data.object;

      // Async payment methods can complete the session before payment settles.
      // Credits are added only once the session is actually paid.
      if (session.payment_status !== "paid") {
        return new Response(null, { status: 200 });
      }

      const customerId =
        typeof session.customer === "string" ? session.customer : "";
      if (customerId === "") {
        return new Response(null, { status: 200 });
      }

      const retrieved = await deps.retrieveSession(session.id);
      const items = retrieved.line_items?.data ?? [];
      if (items.length !== 1) {
        // One checkout grants credits for exactly one configured pack. Multiple
        // or missing items are not trusted to choose a credit amount.
        deps.logError?.(
          "Checkout session has an unexpected line item count",
          new Error(`line item count ${items.length}`),
        );
        return new Response(null, { status: 200 });
      }
      const priceId = items[0]?.price?.id ?? null;

      await deps.applyCredit({
        eventId: event.id,
        sessionId: session.id,
        customerId,
        priceId,
        packs: deps.packs,
      });
    }

    return new Response(null, { status: 200 });
  } catch (error) {
    deps.logError?.("Error processing webhook", error);
    return new Response("Webhook error", { status: 500 });
  }
}
