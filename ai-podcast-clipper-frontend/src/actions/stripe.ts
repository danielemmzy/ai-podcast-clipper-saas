"use server";

import { redirect } from "next/navigation";
import Stripe from "stripe";
import { env } from "~/env";
import { evaluateBillingConfig } from "~/lib/pipeline/billing-config";
import { auth } from "~/server/auth";
import { db } from "~/server/db";

export type PriceId = "small" | "medium" | "large";

function billingStatus() {
  return evaluateBillingConfig({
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
}

export async function createCheckoutSession(priceId: PriceId) {
  const serverSession = await auth();
  if (!serverSession?.user?.id) {
    throw new Error("Unauthorized");
  }

  const billing = billingStatus();
  if (!billing.enabled) {
    throw new Error("Billing is disabled on this install.");
  }
  if (!billing.active) {
    throw new Error("Billing is not configured on this install.");
  }

  const priceIds: Record<PriceId, string> = {
    small: env.STRIPE_SMALL_CREDIT_PACK ?? "",
    medium: env.STRIPE_MEDIUM_CREDIT_PACK ?? "",
    large: env.STRIPE_LARGE_CREDIT_PACK ?? "",
  };
  if (
    !Object.prototype.hasOwnProperty.call(priceIds, priceId) ||
    priceIds[priceId] === ""
  ) {
    throw new Error("Unknown credit pack");
  }

  const user = await db.user.findUniqueOrThrow({
    where: {
      id: serverSession.user.id,
    },
    select: { stripeCustomerId: true },
  });

  if (!user.stripeCustomerId) {
    throw new Error("User has no stripeCustomerId");
  }

  const stripe = new Stripe(env.STRIPE_SECRET_KEY ?? "", {
    apiVersion: "2025-04-30.basil",
  });
  const session = await stripe.checkout.sessions.create({
    line_items: [{ price: priceIds[priceId], quantity: 1 }],
    customer: user.stripeCustomerId,
    mode: "payment",
    success_url: `${env.BASE_URL}/dashboard?success=true`,
  });

  if (!session.url) {
    throw new Error("Failed to create session URL");
  }

  redirect(session.url);
}
