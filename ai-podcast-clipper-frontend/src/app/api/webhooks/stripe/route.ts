// stripe listen --forward-to localhost:3000/api/webhooks/stripe

import Stripe from "stripe";
import { env } from "~/env";
import { db } from "~/server/db";
import { applyCheckoutCredit } from "~/server/stripe-webhook";
import { handleStripeWebhook } from "~/server/stripe-webhook-route";

const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
  apiVersion: "2025-04-30.basil",
});

const webhookSecret = env.STRIPE_WEBHOOK_SECRET;

export async function POST(req: Request): Promise<Response> {
  return handleStripeWebhook(req, {
    webhookSecret,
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
    logError: (message, error) => console.error(message, error),
  });
}
