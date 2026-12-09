/**
 * Who is allowed to create an account.
 *
 * This installation is an operator-only V1: one person runs it, and every
 * account it contains can start scans that spend a GPU allowance and fill a B2
 * bucket. A public "Create account" page therefore is not a feature, it is an
 * exposure — anyone who found the URL could mint a workspace.
 *
 * The policy is deliberately narrow, and defaults to closed:
 *
 *  - `OPERATOR_SIGNUP_CODE` set: registration works, but only with the code.
 *    This is the normal operator path — a long random string in `.env.local`.
 *  - `SIGNUP_ENABLED=true`: registration is open. An explicit, deliberate edit
 *    for a multi-tenant future; it is never the default.
 *  - otherwise: registration is closed. This is what a fresh deployment gets.
 *
 * Comparison is constant-time over digests, so a wrong code of the wrong length
 * does not reveal how long the right one is.
 */

import { createHash, timingSafeEqual } from "node:crypto";

export const SIGNUP_CLOSED_MESSAGE =
  "Sign-up is closed on this installation. It is operated by a single account holder.";

export interface SignupPolicy {
  /** True when an account may be created at all. */
  open: boolean;
  /** The required invite code, or null when none is required. Never logged. */
  code: string | null;
}

export interface ResolveSignupPolicyInput {
  enabled: boolean;
  code: string | undefined;
}

export function resolveSignupPolicy(
  input: ResolveSignupPolicyInput,
): SignupPolicy {
  const code = (input.code ?? "").trim();
  if (code !== "") return { open: true, code };
  if (input.enabled) return { open: true, code: null };
  return { open: false, code: null };
}

export type SignupDecision =
  | { allow: true }
  | {
      allow: false;
      code: "SIGNUP_CLOSED" | "INVITE_REQUIRED" | "INVITE_INVALID";
      message: string;
    };

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time equality; false for an empty provided value. */
export function codesMatch(provided: string, expected: string): boolean {
  if (provided === "" || expected === "") return false;
  const left = digest(provided);
  const right = digest(expected);
  // Equal-length digests, so `timingSafeEqual` never throws.
  return timingSafeEqual(left, right);
}

export function evaluateSignupAttempt(input: {
  policy: SignupPolicy;
  providedCode?: string;
}): SignupDecision {
  const { policy } = input;
  if (!policy.open) {
    return { allow: false, code: "SIGNUP_CLOSED", message: SIGNUP_CLOSED_MESSAGE };
  }
  if (policy.code === null) return { allow: true };

  const provided = (input.providedCode ?? "").trim();
  if (provided === "") {
    return {
      allow: false,
      code: "INVITE_REQUIRED",
      message: "An invitation code is required to create an account.",
    };
  }
  if (!codesMatch(provided, policy.code)) {
    return {
      allow: false,
      code: "INVITE_INVALID",
      message: "That invitation code is not valid.",
    };
  }
  return { allow: true };
}
