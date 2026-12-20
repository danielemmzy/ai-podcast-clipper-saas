import type { VariantProps } from "class-variance-authority";
import {
  ArrowLeftIcon,
  CheckIcon,
  Clock3,
  Coins,
  Download,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import { createCheckoutSession, type PriceId } from "~/actions/stripe";
import { Badge } from "~/components/ui/badge";
import { Button, type buttonVariants } from "~/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "~/components/ui/card";
import { env } from "~/env";
import { evaluateBillingConfig } from "~/lib/pipeline/billing-config";
import { cn } from "~/lib/utils";

interface PricingPlan {
  title: string;
  price: string;
  description: string;
  features: string[];
  buttonText: string;
  buttonVariant: VariantProps<typeof buttonVariants>["variant"];
  isPopular?: boolean;
  savePercentage?: string;
  priceId: PriceId;
}

const plans: PricingPlan[] = [
  {
    title: "Small Pack",
    price: "$9.99",
    description: "Perfect for occasional podcast creators",
    features: ["50 credits", "No expiration", "Download all clips"],
    buttonText: "Buy 50 credits",
    buttonVariant: "outline",
    priceId: "small",
  },
  {
    title: "Medium Pack",
    price: "$24.99",
    description: "Best value for regular podcasters",
    features: ["150 credits", "No expiration", "Download all clips"],
    buttonText: "Buy 150 credits",
    buttonVariant: "default",
    isPopular: true,
    savePercentage: "Save 17%",
    priceId: "medium",
  },
  {
    title: "Large Pack",
    price: "$69.99",
    description: "Ideal for podcast studios and agencies",
    features: ["500 credits", "No expiration", "Download all clips"],
    buttonText: "Buy 500 credits",
    buttonVariant: "outline",
    isPopular: false,
    savePercentage: "Save 30%",
    priceId: "large",
  },
];

const HOW_IT_WORKS = [
  {
    icon: Coins,
    text: "1 credit = 1 minute of podcast processing",
  },
  {
    icon: Sparkles,
    text: "The program will create around 1 clip per 5 minutes of podcast",
  },
  {
    icon: Clock3,
    text: "Credits never expire and can be used anytime",
  },
  {
    icon: CheckIcon,
    text: "Longer podcasts require more credits based on duration",
  },
  {
    icon: Download,
    text: "All packages are one-time purchases (not subscription)",
  },
];

function PricingCard({ plan }: { plan: PricingPlan }) {
  return (
    <Card
      className={cn(
        "relative flex flex-col overflow-hidden transition-[transform,border-color,box-shadow] duration-300 hover:-translate-y-0.5",
        plan.isPopular
          ? "border-primary/40 shadow-[var(--shadow-glow)]"
          : "hover:border-border-strong hover:shadow-[var(--shadow-lg)]",
      )}
    >
      <div
        aria-hidden={!plan.isPopular}
        className={cn(
          "px-5 py-1.5 text-center text-[10px] font-semibold tracking-[0.18em] uppercase",
          plan.isPopular
            ? "text-primary-foreground [background-image:var(--gradient-primary)]"
            : "text-transparent select-none",
        )}
      >
        {plan.isPopular ? "Most popular" : "\u00A0"}
      </div>

      <CardHeader className="gap-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle>{plan.title}</CardTitle>
          {plan.savePercentage && (
            <Badge variant={plan.isPopular ? "default" : "success"}>
              {plan.savePercentage}
            </Badge>
          )}
        </div>
        <div className="flex items-baseline gap-1.5">
          <span className="numeric text-foreground text-4xl font-semibold tracking-[-0.03em]">
            {plan.price}
          </span>
          <span className="text-muted-foreground text-xs">one-time</span>
        </div>
        <CardDescription>{plan.description}</CardDescription>
      </CardHeader>

      <CardContent className="flex-1 space-y-3">
        <div className="bg-border h-px w-full" aria-hidden="true" />
        <ul className="text-muted-foreground space-y-2.5 text-sm">
          {plan.features.map((feature) => (
            <li key={feature} className="flex items-center gap-2.5">
              <span className="border-primary/25 bg-primary-soft text-primary flex size-5 shrink-0 items-center justify-center rounded-full border">
                <CheckIcon className="size-3" aria-hidden="true" />
              </span>
              {feature}
            </li>
          ))}
        </ul>
      </CardContent>

      <CardFooter>
        <form
          action={createCheckoutSession.bind(null, plan.priceId)}
          className="w-full"
        >
          <Button variant={plan.buttonVariant} className="w-full" type="submit">
            {plan.buttonText}
          </Button>
        </form>
      </CardFooter>
    </Card>
  );
}

export default function BillingPage() {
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
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-10">
      <header className="animate-fade-up">
        <Button variant="ghost" size="sm" asChild className="mb-3 -ml-2">
          <Link href="/dashboard">
            <ArrowLeftIcon aria-hidden="true" />
            Back to studio
          </Link>
        </Button>
        <div className="max-w-2xl">
          <p className="text-primary text-[11px] font-medium tracking-[0.16em] uppercase">
            Credits
          </p>
          <h1 className="text-foreground mt-2 text-4xl font-semibold tracking-[-0.035em] text-balance sm:text-5xl">
            Top up when you need it.
          </h1>
          <p className="text-muted-foreground mt-3 text-sm leading-relaxed text-pretty sm:text-base">
            {billing.active
              ? "Purchase credits to process more recordings. The more you buy, the better the value — every pack is a one-time purchase."
              : "Credit purchases are not available on this install."}
          </p>
        </div>
      </header>

      {billing.active ? (
        <div className="animate-fade-up grid grid-cols-1 gap-6 [animation-delay:80ms] md:grid-cols-3">
          {plans.map((plan) => (
            <PricingCard key={plan.title} plan={plan} />
          ))}
        </div>
      ) : (
        <Card className="animate-fade-up [animation-delay:80ms]">
          <CardHeader>
            <CardTitle>
              {billing.enabled
                ? "Billing is not configured"
                : "Billing is disabled"}
            </CardTitle>
            <CardDescription>
              {billing.enabled
                ? "Stripe settings are incomplete on this install. Checkout is unavailable until the operator fixes the configuration."
                : "This operator-only install does not sell credits. Credits are managed by the operator."}
            </CardDescription>
          </CardHeader>
        </Card>
      )}

      <Card className="animate-fade-up [animation-delay:140ms]">
        <CardHeader>
          <CardTitle>How credits work</CardTitle>
          <CardDescription>
            Processing time is the only thing credits measure. Reviews,
            re-ranking and rendering stay under your control.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {HOW_IT_WORKS.map((item) => {
              const Icon = item.icon;
              return (
                <li
                  key={item.text}
                  className="border-border bg-surface-2/30 text-muted-foreground flex items-start gap-2.5 rounded-lg border p-3 text-sm"
                >
                  <span className="border-border bg-surface-2 text-primary mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border">
                    <Icon className="size-3.5" aria-hidden="true" />
                  </span>
                  <span className="leading-relaxed">{item.text}</span>
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
