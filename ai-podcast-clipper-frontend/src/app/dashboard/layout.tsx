"use server";

import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import NavHeader from "~/components/nav-header";
import { Toaster } from "~/components/ui/sonner";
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

  return (
    <div className="relative flex min-h-svh flex-col">
      <NavHeader credits={user.credits} email={user.email} />
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 pt-8 pb-16 sm:px-6 lg:px-8">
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
