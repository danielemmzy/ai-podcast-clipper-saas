import { Inngest } from "inngest";

// Create a client to send and receive events
export const inngest = new Inngest({
  id: "ai-podcast-clipper-frontend",
  // Production must never talk to a local dev server, even if INNGEST_DEV was
  // left set in the environment.
  ...(process.env.NODE_ENV === "production" ? { isDev: false } : {}),
});
