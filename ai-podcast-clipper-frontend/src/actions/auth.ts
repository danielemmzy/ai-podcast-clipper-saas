"use server";

import { env } from "~/env";
import { hashPassword } from "~/lib/auth";
import {
  evaluateSignupAttempt,
  resolveSignupPolicy,
} from "~/lib/pipeline/operator-access";
import { signupSchema, type SignupFormValues } from "~/schemas/auth";
import { db } from "~/server/db";
import Stripe from "stripe";

type SignupResult = {
  success: boolean;
  error?: string;
};

export async function signUp(data: SignupFormValues): Promise<SignupResult> {
  // First, before validation, a database read or any Stripe call: this
  // installation is operator-only, so an account may not be created at all.
  const decision = evaluateSignupAttempt({
    policy: resolveSignupPolicy({
      enabled: env.SIGNUP_ENABLED,
      code: env.OPERATOR_SIGNUP_CODE,
    }),
    providedCode: data.inviteCode,
  });
  if (!decision.allow) {
    return { success: false, error: decision.message };
  }

  const validationResult = signupSchema.safeParse(data);
  if (!validationResult.success) {
    return {
      success: false,
      error: validationResult.error.issues[0]?.message ?? "Invalid input",
    };
  }

  const { email, password } = validationResult.data;

  try {
    const existingUser = await db.user.findUnique({ where: { email } });

    if (existingUser) {
      return {
        success: false,
        error: "Email already in use",
      };
    }

    const hashedPassword = await hashPassword(password);

    // A Stripe customer is a convenience for a billing feature that is still
    // placeholder-only. Failing registration because a placeholder key cannot
    // reach Stripe would make the operator-only path depend on a payment
    // provider it does not use, so the failure is reported and ignored.
    let stripeCustomerId: string | null = null;
    try {
      const stripe = new Stripe(env.STRIPE_SECRET_KEY);
      const stripeCustomer = await stripe.customers.create({
        email: email.toLowerCase(),
      });
      stripeCustomerId = stripeCustomer.id;
    } catch (error) {
      console.warn(
        "Signup: Stripe customer creation failed; the account is created without one.",
        error instanceof Error ? error.message : "unknown error",
      );
    }

    await db.user.create({
      data: {
        email,
        password: hashedPassword,
        ...(stripeCustomerId === null ? {} : { stripeCustomerId }),
      },
    });

    return { success: true };
  } catch {
    // Never leak a database or Stripe message to an unauthenticated form.
    return { success: false, error: "An error occured during signup" };
  }
}
