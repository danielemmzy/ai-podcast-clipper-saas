"use server";

import { redirect } from "next/navigation";
import { AuthShell } from "~/components/auth-shell";
import { LoginForm } from "~/components/login-form";
import { env } from "~/env";
import { resolveSignupPolicy } from "~/lib/pipeline/operator-access";
import { auth } from "~/server/auth";

export default async function Page() {
  const session = await auth();

  if (session) {
    redirect("/dashboard");
  }

  const signupPolicy = resolveSignupPolicy({
    enabled: env.SIGNUP_ENABLED,
    code: env.OPERATOR_SIGNUP_CODE,
  });

  return (
    <AuthShell>
      <LoginForm signupOpen={signupPolicy.open} />
    </AuthShell>
  );
}
