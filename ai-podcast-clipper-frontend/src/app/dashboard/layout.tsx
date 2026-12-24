"use server";

import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import NavHeader from "~/components/nav-header";
import { Toaster } from "~/components/ui/sonner";
import { env } from "~/env";
import { evaluateBillingConfig } from "~/lib/pipeline/billing-config";
import { auth } from "~/server/auth";
import { db } from "~/server/db";

export default async function DashboardLayout({
  children,
}: {
  children: ReactNode;
}) {
  const session = await auth();

  if (!session?.user?.id) {
    redirect("/login");
  }

  const user = await db.user.findUniqueOrThrow({
    where: { id: session.user.id },
    select: { credits: true, email: true },
  });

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

  return (
    <div className="relative flex min-h-svh flex-col">
      <a
        href="#main-content"
        className="focus:bg-primary focus:text-primary-foreground sr-only z-50 rounded-md px-4 py-2 focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to main content
      </a>
      <NavHeader
        credits={user.credits}
        email={user.email}
        billingActive={billing.active}
      />
      <main
        id="main-content"
        tabIndex={-1}
        className="mx-auto w-full max-w-7xl flex-1 px-4 pt-8 pb-16 focus:outline-none sm:px-6 lg:px-8"
      >
        {children}
      </main>
      <footer className="border-border/60 border-t">
        <div className="text-muted-foreground mx-auto flex w-full max-w-7xl flex-col gap-2 px-4 py-6 text-xs sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
          <p>Nothing renders until you approve it.</p>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>Local rendering</span>
            <span aria-hidden="true" className="text-border-strong">
              ·
            </span>
            <span>Gemini free tier</span>
            <span aria-hidden="true" className="text-border-strong">
              ·
            </span>
            <span>Artifacts in your own storage</span>
          </p>
        </div>
      </footer>
      <Toaster />
    </div>
  );
}
