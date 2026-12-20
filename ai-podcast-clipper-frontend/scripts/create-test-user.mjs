/**
 * Creates (or resets) an operator account without using public signup or Stripe.
 *
 * Usage:
 *   node --env-file=.env.local scripts/create-test-user.mjs you@example.com "your-password" [credits]
 *
 * Why: public signup is closed on the operator-only install, and billing is
 * disabled by default. This script writes the user row directly, which is the
 * supported first-account path for V1. Use a disposable database for local QA.
 */
import { PrismaClient } from "@prisma/client";
import { hash } from "bcryptjs";

const [email, password, creditsArg] = process.argv.slice(2);

if (!email || !password) {
  console.error('Usage: node --env-file=.env.local scripts/create-test-user.mjs <email> <password> [credits]');
  process.exit(1);
}

if (password.length < 8) {
  console.error("Password must be at least 8 characters (matches signupSchema).");
  process.exit(1);
}

const credits = Number.parseInt(creditsArg ?? "10", 10) || 10;
const db = new PrismaClient();

try {
  const passwordHash = await hash(password, 12);
  const normalizedEmail = email.toLowerCase();

  const existing = await db.user.findUnique({ where: { email: normalizedEmail } });

  const user = existing
    ? await db.user.update({
        where: { id: existing.id },
        data: { password: passwordHash, credits },
      })
    : await db.user.create({
        data: { email: normalizedEmail, password: passwordHash, credits },
      });

  console.log(existing ? "Updated existing user:" : "Created user:");
  console.log("  id     :", user.id);
  console.log("  email  :", user.email);
  console.log("  credits:", user.credits);
  console.log("Log in at http://localhost:3000/login with the password you passed in.");
} finally {
  await db.$disconnect();
}
