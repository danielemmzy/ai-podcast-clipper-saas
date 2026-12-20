/**
 * Idempotent Stripe checkout credit application.
 *
 * Stripe delivers webhooks at least once, so the same
 * `checkout.session.completed` event can arrive several times. Credits must be
 * added once. The existing `AuditEvent` table is used as the idempotency ledger:
 * its primary key is deterministic (`stripe:<eventId>`), so a duplicate insert
 * fails with a unique violation and rolls the whole transaction back before any
 * credit is added. No schema change is required.
 */

import type { PrismaClient } from "@prisma/client";

export interface CreditPackPrices {
  small: string | undefined;
  medium: string | undefined;
  large: string | undefined;
}

/** Configuration problems that must be fixed before trusting a paid webhook. */
export function creditPackConfigurationProblems(
  packs: CreditPackPrices,
): string[] {
  const problems: string[] = [];
  const entries = Object.entries(packs) as Array<[
    keyof CreditPackPrices,
    string | undefined,
  ]>;
  const seen = new Map<string, keyof CreditPackPrices>();
  for (const [name, raw] of entries) {
    const priceId = (raw ?? "").trim();
    if (priceId === "") {
      problems.push(`${name} price id is missing`);
      continue;
    }
    if (/placeholder/i.test(priceId)) {
      problems.push(`${name} price id is still a placeholder`);
    }
    const previous = seen.get(priceId);
    if (previous !== undefined) {
      problems.push(`${previous} and ${name} share the same price id`);
    } else {
      seen.set(priceId, name);
    }
  }
  return problems;
}

/** Number of credits sold by each configured Stripe price, or 0 if unknown. */
export function creditsForPrice(
  priceId: string | null | undefined,
  packs: CreditPackPrices,
): number {
  if (typeof priceId !== "string" || priceId.length === 0) return 0;
  if (priceId === packs.small) return 50;
  if (priceId === packs.medium) return 150;
  if (priceId === packs.large) return 500;
  return 0;
}

export interface ApplyCheckoutCreditInput {
  eventId: string;
  sessionId: string;
  customerId: string;
  priceId: string | null;
  packs: CreditPackPrices;
}

export type ApplyCheckoutCreditResult =
  | { applied: true; duplicate: false; credits: number }
  | { applied: false; duplicate: true; credits: 0 }
  | { applied: false; duplicate: false; credits: 0 };

/**
 * Add credits for one paid checkout event. Returns `duplicate: true` when the
 * event was already processed. Throws when the customer does not exist, so
 * Stripe can retry instead of silently dropping a paid purchase.
 */
export async function applyCheckoutCredit(
  db: PrismaClient,
  input: ApplyCheckoutCreditInput,
): Promise<ApplyCheckoutCreditResult> {
  const credits = creditsForPrice(input.priceId, input.packs);
  if (credits <= 0) {
    return { applied: false, duplicate: false, credits: 0 };
  }

  const applied = await db.$transaction(async (tx) => {
    // `skipDuplicates` turns the primary-key conflict into count 0, without an
    // exception or an error log for a normal webhook replay.
    const claimed = await tx.auditEvent.createMany({
      data: [
        {
          id: `stripe:${input.eventId}`,
          actor: "stripe",
          action: "stripe.checkout.completed",
          detail: {
            eventId: input.eventId,
            sessionId: input.sessionId,
            customerId: input.customerId,
            priceId: input.priceId,
            credits,
          },
        },
      ],
      skipDuplicates: true,
    });
    if (claimed.count === 0) return false;

    await tx.user.update({
      where: { stripeCustomerId: input.customerId },
      data: { credits: { increment: credits } },
    });
    return true;
  });

  if (!applied) return { applied: false, duplicate: true, credits: 0 };
  return { applied: true, duplicate: false, credits };
}
