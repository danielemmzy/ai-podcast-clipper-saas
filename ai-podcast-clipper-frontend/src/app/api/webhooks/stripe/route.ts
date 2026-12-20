// stripe listen --forward-to localhost:3000/api/webhooks/stripe

import Stripe from "stripe";
import { env } from "~/env";
import { evaluateBillingConfig } from "~/lib/pipeline/billing-config";
import { redactText } from "~/lib/pipeline/log";
import { db } from "~/server/db";
import { applyCheckoutCredit } from "~/server/stripe-webhook";
import { handleStripeWebhook } from "~/server/stripe-webhook-route";

export async function POST(req: Request): Promise<Response> {
  const billing = evaluateBillingConfig({
    enabled: env.BILLING_ENABLED,
    secretKey: env.STRIPE_SECRET_KEY,
    publishableKey: env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    packs: {
      small: env.STRIPE_SMALL_CREDIT_PACK,
      medium: env.STRIPE_MEDIUM_CREDIT_PACK,
      large: env.STRIPE_LARGE_CREDIT_PACK,
    },
  });

  if (!billing.enabled) {
    return new Response("Billing is disabled", { status: 503 });
  }
  if (!billing.active) {
    console.error(
      `Stripe webhook refused: billing configuration problems: ${billing.problems.join("; ")}`,
    );
    return new Response("Billing configuration is incomplete", { status: 500 });
  }

  const stripe = new Stripe(env.STRIPE_SECRET_KEY ?? "", {
    apiVersion: "2025-04-30.basil",
  });

  return handleStripeWebhook(req, {
    webhookSecret: env.STRIPE_WEBHOOK_SECRET ?? "",
    constructEvent: (body, signature, secret) =>
      stripe.webhooks.constructEvent(body, signature, secret),
    retrieveSession: (sessionId) =>
      stripe.checkout.sessions.retrieve(sessionId, {
        expand: ["line_items"],
      }),
    applyCredit: (input) => applyCheckoutCredit(db, input),
    packs: {
      small: env.STRIPE_SMALL_CREDIT_PACK,
      medium: env.STRIPE_MEDIUM_CREDIT_PACK,
      large: env.STRIPE_LARGE_CREDIT_PACK,
    },
    logError: (message, error) =>
      console.error(
        message,
        redactText(error instanceof Error ? error.message : String(error)),
      ),
  });
}
