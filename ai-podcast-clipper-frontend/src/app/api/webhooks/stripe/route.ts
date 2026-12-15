// stripe listen --forward-to localhost:3000/api/webhooks/stripe

import { NextResponse } from "next/server";
import Stripe from "stripe";
import { env } from "~/env";
import { db } from "~/server/db";
import { applyCheckoutCredit } from "~/server/stripe-webhook";

const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
  apiVersion: "2025-04-30.basil",
});

const webhookSecret = env.STRIPE_WEBHOOK_SECRET;

export async function POST(req: Request) {
  try {
    const body = await req.text();
    const signature = req.headers.get("stripe-signature") ?? "";

    let event: Stripe.Event;

    try {
      event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
    } catch (error) {
      console.error("Webhook signature verification failed", error);
      return new NextResponse("Webhook signature verification failed", {
        status: 400,
      });
    }

    if (event.type === "checkout.session.completed") {
      const session = event.data.object;

      // Async payment methods can complete the session before payment settles.
      // Credits are added only once the session is actually paid.
      if (session.payment_status !== "paid") {
        return new NextResponse(null, { status: 200 });
      }

      const customerId =
        typeof session.customer === "string" ? session.customer : "";
      if (customerId === "") {
        return new NextResponse(null, { status: 200 });
      }

      const retrievedSession = await stripe.checkout.sessions.retrieve(
        session.id,
        { expand: ["line_items"] },
      );
      const lineItems = retrievedSession.line_items;
      const priceId = lineItems?.data[0]?.price?.id ?? null;

      await applyCheckoutCredit(db, {
        eventId: event.id,
        sessionId: session.id,
        customerId,
        priceId,
        packs: {
          small: env.STRIPE_SMALL_CREDIT_PACK,
          medium: env.STRIPE_MEDIUM_CREDIT_PACK,
          large: env.STRIPE_LARGE_CREDIT_PACK,
        },
      });
    }

    return new NextResponse(null, { status: 200 });
  } catch (error) {
    console.error("Error processing webhook:", error);
    return new NextResponse("Webhook error", { status: 500 });
  }
}
