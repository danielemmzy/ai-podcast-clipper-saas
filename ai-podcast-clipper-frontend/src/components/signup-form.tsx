"use client";

import { cn } from "~/lib/utils";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Button } from "./ui/button";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight } from "lucide-react";
import { signupSchema, type SignupFormValues } from "~/schemas/auth";
import { signUp } from "~/actions/auth";
import { signIn } from "next-auth/react";
import { useRouter } from "next/navigation";

export function SignupForm({
  inviteRequired = false,
  className,
  ...props
}: React.ComponentPropsWithoutRef<"div"> & {
  /** True when the installation requires an operator invitation code. */
  inviteRequired?: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const router = useRouter();

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<SignupFormValues>({ resolver: zodResolver(signupSchema) });

  const onSubmit = async (data: SignupFormValues) => {
    try {
      setIsSubmitting(true);
      setError(null);

      const result = await signUp(data);
      if (!result.success) {
        setError(result.error ?? "An error occured during signup");
        return;
      }

      const signUpResult = await signIn("credentials", {
        email: data.email,
        password: data.password,
        redirect: false,
      });

      if (signUpResult?.error) {
        setError(
          "Account created but couldn't sign in automatically. Please try again.",
        );
      } else {
        router.push("/dashboard");
      }
    } catch (error) {
      console.error("Sign up failed", error);
      setError("An unexpected error occured");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className={cn("flex flex-col gap-6", className)} {...props}>
      <Card className="overflow-hidden">
        <div
          aria-hidden="true"
          className="h-1 w-full [background-image:var(--gradient-primary)]"
        />
        <CardHeader className="gap-1.5">
          <p className="text-primary text-[10px] font-medium tracking-[0.2em] uppercase">
            Start clipping
          </p>
          <CardTitle className="text-2xl">Create your studio</CardTitle>
          <CardDescription>
            One account for your sources, reviews and rendered clips.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form method="post" onSubmit={handleSubmit(onSubmit)} noValidate>
            <div className="flex flex-col gap-5">
              <div className="grid grid-cols-1 gap-2">
                <Label htmlFor="email">Email</Label>
                <Input
                  id="email"
                  type="email"
                  autoComplete="email"
                  placeholder="m@example.com"
                  required
                  aria-invalid={errors.email !== undefined}
                  aria-describedby={
                    errors.email ? "signup-email-error" : undefined
                  }
                  {...register("email")}
                />
                {errors.email && (
                  <p
                    id="signup-email-error"
                    role="alert"
                    className="text-destructive text-xs"
                  >
                    {errors.email.message}
                  </p>
                )}
              </div>
              <div className="grid grid-cols-1 gap-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="password">Password</Label>
                  <span className="text-muted-foreground text-[11px]">
                    8 characters minimum
                  </span>
                </div>
                <Input
                  id="password"
                  type="password"
                  autoComplete="new-password"
                  required
                  aria-invalid={errors.password !== undefined}
                  aria-describedby="signup-password-hint"
                  {...register("password")}
                />
                {errors.password && (
                  <p
                    id="signup-password-hint"
                    role="alert"
                    className="text-destructive text-xs"
                  >
                    {errors.password.message}
                  </p>
                )}
              </div>

              {inviteRequired && (
                <div className="grid grid-cols-1 gap-2">
                  <Label htmlFor="inviteCode">Invitation code</Label>
                  <Input
                    id="inviteCode"
                    type="password"
                    autoComplete="off"
                    required
                    aria-invalid={errors.inviteCode !== undefined}
                    {...register("inviteCode")}
                  />
                  <p className="text-muted-foreground text-[11px]">
                    This installation is operated by a single account holder.
                  </p>
                </div>
              )}

              {error && (
                <p
                  role="alert"
                  className="border-destructive/30 bg-destructive/8 text-foreground flex items-start gap-2 rounded-lg border p-3 text-xs"
                >
                  <AlertTriangle
                    className="text-destructive mt-0.5 size-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  {error}
                </p>
              )}

              <Button
                type="submit"
                size="lg"
                className="w-full"
                disabled={isSubmitting}
              >
                {isSubmitting ? "Creating account…" : "Create account"}
                {!isSubmitting && <ArrowRight aria-hidden="true" />}
              </Button>
            </div>
            <div className="text-muted-foreground mt-5 text-center text-xs">
              Already have an account?{" "}
              <Link
                href="/login"
                className="text-foreground hover:text-primary font-medium underline underline-offset-4 transition-colors"
              >
                Sign in
              </Link>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
