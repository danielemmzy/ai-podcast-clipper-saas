import Link from "next/link";
import type { ReactNode } from "react";
import { Clapperboard, ShieldCheck, Sparkles, Wallet } from "lucide-react";

const POINTS = [
  {
    icon: ShieldCheck,
    title: "Review before render",
    body: "Nothing renders until you approve the exact cut.",
  },
  {
    icon: Sparkles,
    title: "Free-tier scanning",
    body: "Gemini free tier only — quota pauses, never a silent upgrade.",
  },
  {
    icon: Wallet,
    title: "Your own storage",
    body: "Clips and artifacts land in the bucket you control.",
  },
] as const;

/**
 * Shared authentication frame. The brand panel is decorative on small screens
 * so the form stays the only thing competing for attention.
 */
export function AuthShell({ children }: { children: ReactNode }) {
  return (
    <main className="relative flex min-h-svh items-center justify-center overflow-hidden px-4 py-10 sm:px-6">
      <div
        aria-hidden="true"
        className="ambient-grid pointer-events-none absolute inset-0 opacity-70"
      />
      <div className="relative grid w-full max-w-5xl grid-cols-1 items-center gap-12 lg:grid-cols-[1.05fr_minmax(0,0.9fr)]">
        <section className="hidden lg:block">
          <Link href="/" className="inline-flex items-center gap-2.5">
            <span className="text-primary-foreground flex size-10 items-center justify-center rounded-xl [background-image:var(--gradient-primary)] shadow-[0_1px_0_0_oklch(1_0_0/0.3)_inset,0_10px_28px_-12px_oklch(0.8_0.135_78/0.75)]">
              <Clapperboard className="size-5" aria-hidden="true" />
            </span>
            <span className="flex flex-col leading-none">
              <span className="text-foreground text-base font-semibold tracking-tight">
                Clipper
              </span>
              <span className="text-muted-foreground mt-0.5 text-[9px] font-medium tracking-[0.24em] uppercase">
                Studio
              </span>
            </span>
          </Link>

          <h1 className="text-foreground mt-9 text-4xl font-semibold tracking-[-0.04em] text-balance">
            The editing room for{" "}
            <span className="text-gradient">long recordings</span>.
          </h1>
          <p className="text-muted-foreground mt-3 max-w-md text-sm leading-relaxed">
            Scan hours of audio, rank the moments worth posting, and render
            vertical clips with burned captions — all under your control.
          </p>

          <ul className="mt-9 space-y-4">
            {POINTS.map((point) => {
              const Icon = point.icon;
              return (
                <li key={point.title} className="flex items-start gap-3">
                  <span className="border-border bg-surface-2 text-primary mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border">
                    <Icon className="size-3.5" aria-hidden="true" />
                  </span>
                  <div>
                    <p className="text-foreground text-sm font-medium">
                      {point.title}
                    </p>
                    <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                      {point.body}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        <div className="w-full max-w-sm justify-self-center lg:justify-self-end">
          <Link
            href="/"
            className="mb-7 inline-flex items-center gap-2.5 lg:hidden"
          >
            <span className="text-primary-foreground flex size-9 items-center justify-center rounded-xl [background-image:var(--gradient-primary)]">
              <Clapperboard className="size-4" aria-hidden="true" />
            </span>
            <span className="flex flex-col leading-none">
              <span className="text-foreground text-[15px] font-semibold tracking-tight">
                Clipper
              </span>
              <span className="text-muted-foreground mt-0.5 text-[9px] font-medium tracking-[0.24em] uppercase">
                Studio
              </span>
            </span>
          </Link>
          {children}
        </div>
      </div>
    </main>
  );
}
