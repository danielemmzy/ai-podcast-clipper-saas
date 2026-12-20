"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { signOut } from "next-auth/react";
import {
  Clapperboard,
  CreditCard,
  Gauge,
  LayoutGrid,
  Sparkles,
} from "lucide-react";

import { cn } from "~/lib/utils";
import { Avatar, AvatarFallback } from "./ui/avatar";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

const NAV_LINKS = [
  { href: "/dashboard", label: "Studio", icon: LayoutGrid },
  { href: "/dashboard/usage", label: "Usage", icon: Gauge },
  { href: "/dashboard/billing", label: "Billing", icon: CreditCard },
] as const;

function isActive(pathname: string, href: string): boolean {
  return href === "/dashboard"
    ? pathname === "/dashboard" || pathname.startsWith("/dashboard/sources")
    : pathname.startsWith(href);
}

const NavHeader = ({
  credits,
  email,
  billingActive,
}: {
  credits: number;
  email: string;
  billingActive: boolean;
}) => {
  const pathname = usePathname();

  return (
    <header className="border-border/70 bg-background/70 sticky top-0 z-40 border-b backdrop-blur-xl">
      <div className="mx-auto flex h-16 w-full max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
        <div className="flex min-w-0 items-center gap-6">
          <Link
            href="/dashboard"
            className="group flex shrink-0 items-center gap-2.5"
          >
            <span className="text-primary-foreground relative flex size-9 items-center justify-center rounded-xl [background-image:var(--gradient-primary)] shadow-[0_1px_0_0_oklch(1_0_0/0.3)_inset,0_8px_20px_-10px_oklch(0.8_0.135_78/0.7)] transition-transform duration-300 ease-[var(--ease-spring)] group-hover:-rotate-3">
              <Clapperboard className="size-[18px]" aria-hidden="true" />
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

          <nav
            aria-label="Primary"
            className="hidden items-center gap-1 md:flex"
          >
            {NAV_LINKS.map((link) => {
              const active = isActive(pathname, link.href);
              const Icon = link.icon;
              return (
                <Link
                  key={link.href}
                  href={link.href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-medium transition-colors duration-200",
                    active
                      ? "bg-surface-2 text-foreground shadow-[inset_0_1px_0_0_oklch(1_0_0/0.05)]"
                      : "text-muted-foreground hover:bg-surface-2/60 hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                  {link.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2">
          <div className="border-border bg-surface-2/60 hidden items-center gap-1.5 rounded-full border py-1.5 pr-3 pl-2.5 text-xs sm:flex">
            <Sparkles className="text-primary size-3.5" aria-hidden="true" />
            <span className="numeric text-foreground font-medium">
              {credits}
            </span>
            <span className="text-muted-foreground">credits</span>
          </div>

          {billingActive && (
            <Button
              variant="outline"
              size="sm"
              asChild
              className="hidden sm:inline-flex"
            >
              <Link href="/dashboard/billing">Buy credits</Link>
            </Button>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                aria-label={`Account menu for ${email}`}
                className="hover:bg-surface-2 size-9 rounded-full p-0"
              >
                <Avatar className="size-8">
                  <AvatarFallback>{email.charAt(0)}</AvatarFallback>
                </Avatar>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel className="flex flex-col gap-0.5">
                <span className="text-muted-foreground text-[10px] font-medium tracking-[0.14em] uppercase">
                  Signed in
                </span>
                <span className="text-foreground truncate text-xs font-normal">
                  {email}
                </span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild>
                <Link href="/dashboard">
                  <LayoutGrid aria-hidden="true" />
                  Studio
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                <Link href="/dashboard/usage">
                  <Gauge aria-hidden="true" />
                  Usage
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                <Link href="/dashboard/billing">
                  <CreditCard aria-hidden="true" />
                  Billing
                </Link>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onClick={() => signOut({ redirectTo: "/login" })}
              >
                Sign out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </header>
  );
};

export default NavHeader;
