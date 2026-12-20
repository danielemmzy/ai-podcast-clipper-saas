/**
 * Billing configuration readiness.
 *
 * V1 is an operator-only install. Billing is off unless the operator turns it
 * on with `BILLING_ENABLED=true`. When it is off, Stripe variables may be
 * empty and no Stripe call is made. When it is on, checkout and the webhook
 * require a complete, non-placeholder Stripe configuration.
 *
 * This module is pure so the actions, webhook route and tests agree on the
 * same rules. Problems name variables only; values are never returned.
 */

export interface BillingPackIds {
  small?: string | null;
  medium?: string | null;
  large?: string | null;
}

export interface BillingConfigInput {
  enabled: boolean;
  secretKey?: string | null;
  publishableKey?: string | null;
  webhookSecret?: string | null;
  packs: BillingPackIds;
}

export interface BillingConfigStatus {
  /** The operator switch is on. */
  enabled: boolean;
  /** Billing is on and every required value is valid. */
  active: boolean;
  /** Safe variable-level problems. Always empty when billing is disabled. */
  problems: string[];
}

function trimmed(value: string | null | undefined): string {
  return (value ?? "").trim();
}

function isPlaceholder(value: string): boolean {
  return /placeholder/i.test(value);
}

function keyProblem(
  name: string,
  value: string,
  prefixes: readonly string[],
): string | null {
  if (value === "") return `${name} is missing`;
  if (isPlaceholder(value)) return `${name} is a placeholder`;
  if (!prefixes.some((prefix) => value.startsWith(prefix))) {
    return `${name} must start with ${prefixes.join(" or ")}`;
  }
  return null;
}

export function evaluateBillingConfig(
  input: BillingConfigInput,
): BillingConfigStatus {
  if (!input.enabled) {
    return { enabled: false, active: false, problems: [] };
  }

  const problems: string[] = [];
  const secretKey = trimmed(input.secretKey);
  const publishableKey = trimmed(input.publishableKey);
  const webhookSecret = trimmed(input.webhookSecret);

  const secretProblem = keyProblem("STRIPE_SECRET_KEY", secretKey, [
    "sk_test_",
    "sk_live_",
  ]);
  if (secretProblem !== null) problems.push(secretProblem);

  const publishableProblem = keyProblem(
    "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
    publishableKey,
    ["pk_test_", "pk_live_"],
  );
  if (publishableProblem !== null) problems.push(publishableProblem);

  const webhookProblem = keyProblem(
    "STRIPE_WEBHOOK_SECRET",
    webhookSecret,
    ["whsec_"],
  );
  if (webhookProblem !== null) problems.push(webhookProblem);

  const entries: Array<[string, string]> = [
    ["STRIPE_SMALL_CREDIT_PACK", trimmed(input.packs.small)],
    ["STRIPE_MEDIUM_CREDIT_PACK", trimmed(input.packs.medium)],
    ["STRIPE_LARGE_CREDIT_PACK", trimmed(input.packs.large)],
  ];
  const seen = new Map<string, string>();
  for (const [name, value] of entries) {
    if (value === "") {
      problems.push(`${name} is missing`);
      continue;
    }
    if (isPlaceholder(value)) {
      problems.push(`${name} is a placeholder`);
      continue;
    }
    const previous = seen.get(value);
    if (previous !== undefined) {
      problems.push(`${previous} and ${name} share the same price id`);
    } else {
      seen.set(value, name);
    }
  }

  return {
    enabled: true,
    active: problems.length === 0,
    problems,
  };
}
