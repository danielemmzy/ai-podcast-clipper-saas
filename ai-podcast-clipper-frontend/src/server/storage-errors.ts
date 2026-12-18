/** Sanitize provider error messages before they reach a client response. */
import { redactText } from "../lib/pipeline/log.ts";

export function sanitizeStorageError(error: unknown): string {
  const raw = error instanceof Error ? error.message : "Unknown storage error";
  const redacted = redactText(raw).replace(/\s+/g, " ").trim();
  if (redacted === "") return "Storage request failed.";
  return redacted.length > 240 ? `${redacted.slice(0, 237)}...` : redacted;
}
