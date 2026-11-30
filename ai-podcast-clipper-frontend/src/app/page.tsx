import { redirect } from "next/navigation";

/**
 * The product entry point is the studio. Keeping the root as a redirect avoids
 * exposing the framework starter page and sends a signed-out visitor through
 * the dashboard's own auth guard.
 */
export default function HomePage() {
  redirect("/dashboard");
}
