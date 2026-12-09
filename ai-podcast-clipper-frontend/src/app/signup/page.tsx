"use server";

import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthShell } from "~/components/auth-shell";
import { SignupForm } from "~/components/signup-form";
import { Button } from "~/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "~/components/ui/card";
import { env } from "~/env";
import {
  SIGNUP_CLOSED_MESSAGE,
  resolveSignupPolicy,
} from "~/lib/pipeline/operator-access";
import { auth } from "~/server/auth";

export default async function Page() {
  const session = await auth();

  if (session) {
    redirect("/dashboard");
  }

  // The page reports the policy; `signUp` enforces it. Rendering a form that
  // the action would always refuse would be a placeholder success path.
  const policy = resolveSignupPolicy({
    enabled: env.SIGNUP_ENABLED,
    code: env.OPERATOR_SIGNUP_CODE,
  });

  if (!policy.open) {
    return (
      <AuthShell>
        <Card className="overflow-hidden">
          <div
            aria-hidden="true"
            className="h-1 w-full [background-image:var(--gradient-primary)]"
          />
          <CardHeader className="gap-1.5">
            <p className="text-primary text-[10px] font-medium tracking-[0.2em] uppercase">
              Operator only
            </p>
            <CardTitle className="text-2xl">Sign-up is closed</CardTitle>
            <CardDescription>{SIGNUP_CLOSED_MESSAGE}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="text-muted-foreground text-sm">
              If you hold the operator account, sign in instead.
            </p>
            <Button asChild className="w-full">
              <Link href="/login">Go to sign in</Link>
            </Button>
          </CardContent>
        </Card>
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <SignupForm inviteRequired={policy.code !== null} />
    </AuthShell>
  );
}
