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
import { loginSchema, type LoginFormValues } from "~/schemas/auth";
import { signIn } from "next-auth/react";
import { useRouter } from "next/navigation";

export function LoginForm({
  signupOpen = false,
  className,
  ...props
}: React.ComponentPropsWithoutRef<"div"> & {
  /** Hidden when this installation does not accept new accounts. */
  signupOpen?: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const router = useRouter();

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<LoginFormValues>({ resolver: zodResolver(loginSchema) });

  const onSubmit = async (data: LoginFormValues) => {
    try {
      setIsSubmitting(true);
      setError(null);

      const signInResult = await signIn("credentials", {
        email: data.email,
        password: data.password,
        redirect: false,
      });

      if (signInResult?.error) {
        setError("Invalid email or password.");
      } else {
        router.push("/dashboard");
      }
    } catch (error) {
      console.error("Sign in failed", error);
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
            Welcome back
          </p>
          <CardTitle className="text-2xl">Log in</CardTitle>
          <CardDescription>
            Open your studio to review candidates and render clips.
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
                    errors.email ? "login-email-error" : undefined
                  }
                  {...register("email")}
                />
                {errors.email && (
                  <p
                    id="login-email-error"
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
                </div>
                <Input
                  id="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  aria-invalid={errors.password !== undefined}
                  aria-describedby={
                    errors.password ? "login-password-error" : undefined
                  }
                  {...register("password")}
                />
                {errors.password && (
                  <p
                    id="login-password-error"
                    role="alert"
                    className="text-destructive text-xs"
                  >
                    {errors.password.message}
                  </p>
                )}
              </div>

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
                {isSubmitting ? "Logging in…" : "Log in"}
                {!isSubmitting && <ArrowRight aria-hidden="true" />}
              </Button>
            </div>
            {signupOpen ? (
              <div className="text-muted-foreground mt-5 text-center text-xs">
                Don&apos;t have an account?{" "}
                <Link
                  href="/signup"
                  className="text-foreground hover:text-primary font-medium underline underline-offset-4 transition-colors"
                >
                  Sign up
                </Link>
              </div>
            ) : (
              <p className="text-muted-foreground mt-5 text-center text-xs">
                This installation is operated by a single account holder.
              </p>
            )}
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
