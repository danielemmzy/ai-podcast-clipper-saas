import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";

export const env = createEnv({
  /**
   * Specify your server-side environment variables schema here. This way you can ensure the app
   * isn't built with invalid env vars.
   */
  server: {
    AUTH_SECRET:
      process.env.NODE_ENV === "production"
        ? z.string()
        : z.string().optional(),
    DATABASE_URL: z.string().url(),
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    AWS_ACCESS_KEY_ID: z.string(),
    AWS_SECRET_ACCESS_KEY: z.string(),
    AWS_REGION: z.string(),
    S3_BUCKET_NAME: z.string(),
    // Only for S3-compatible providers (Backblaze B2, R2, MinIO). Unset for AWS.
    S3_ENDPOINT: z.string().url().optional(),
    PROCESS_VIDEO_ENDPOINT: z.string(),
    PROCESS_VIDEO_ENDPOINT_AUTH: z.string(),
    /**
     * T-005 rollback switch. The legacy ingest holds one HTTP request open for
     * the whole processing call, which is what produced the 408s. When this is
     * `true` that path refuses to run and the v2 scan path is the only one.
     * Default `true`: V1 uses the v2 source pipeline. Set `false` only for the
     * retired legacy process-video workflow.
     */
    FEATURE_SOURCE_V2: z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
    /**
     * `disabled` (default) means no worker client is configured.
     * `fake` is the deterministic in-memory gateway, for offline development.
     * `http` uses WORKER_URL (T-016). There is deliberately no implicit
     * fallback: a misconfigured worker must look misconfigured.
     */
    WORKER_GATEWAY: z.enum(["disabled", "fake", "http"]).default("disabled"),
    /** Base URL of the Modal worker, e.g. https://workspace--clipper.modal.run */
    WORKER_URL: z.string().url().optional(),
    /** Bearer token the worker expects, when it enforces one. */
    WORKER_TOKEN: z.string().min(1).optional(),
    /**
     * T-019. The UTC instant at which the CURRENT Modal included-credit period
     * began, as shown on the Modal billing/usage page. Format: any string
     * `Date.parse` accepts; prefer ISO-8601 UTC, e.g. `2026-02-01T00:00:00Z`.
     *
     * The ledger treats it as a monthly anniversary in UTC: it preserves the
     * day-of-month and time-of-day and rolls forward adding calendar months, so
     * the value must be the exact period START, not a renewal date or a guess.
     *
     * Safe derivation (do NOT guess):
     *   1. Open the Modal dashboard -> Billing/Usage for the workspace and read
     *      the current included-credit period's start date and the timezone it
     *      is shown in.
     *   2. If it is shown in UTC, use that instant directly. If it is shown in
     *      another timezone, convert the local midnight/instant to the same
     *      UTC instant (the value the ledger rolls forward must be a real UTC
     *      timestamp, not a wall-clock time relabelled as UTC).
     *   3. If the timezone or boundary cannot be confirmed, leave it UNSET: the
     *      gate pauses rather than risking an early cap reset.
     *
     * Deliberately has no default: an unset anchor makes the ledger pause at the
     * boundary instead of guessing a calendar month.
     */
    MODAL_CREDIT_PERIOD_START: z
      .string()
      .refine((value) => !Number.isNaN(Date.parse(value)), {
        message: "MODAL_CREDIT_PERIOD_START must be a parseable date",
      })
      .optional(),
    /**
     * The application cap. It can be lowered, never raised: values above 24 are
     * rejected when the ledger is constructed, so the $24 ceiling cannot be
     * lifted by editing an env file.
     */
    MODAL_MONTHLY_CAP_USD: z.coerce.number().positive().default(24),
    /**
     * The Modal dashboard's remaining credit balance, read by the operator
     * immediately before dispatch (O-01). The dashboard balance is authoritative
     * for the workspace; the gate refuses when it is absent rather than
     * assuming the $24 cap is the only wall.
     */
    MODAL_DASHBOARD_REMAINING_USD: z.coerce.number().nonnegative().optional(),
    /**
     * When the operator read the dashboard balance. A missing or stale
     * observation blocks dispatch; it must be under 30 minutes old.
     */
    MODAL_DASHBOARD_BALANCE_OBSERVED_AT: z
      .string()
      .refine((value) => !Number.isNaN(Date.parse(value)), {
        message:
          "MODAL_DASHBOARD_BALANCE_OBSERVED_AT must be a parseable date",
      })
      .optional(),
    /** Optional project ceiling. Defaults to $22 and cannot be raised above it. */
    MODAL_PROJECT_CEILING_USD: z.coerce.number().positive().optional(),
    /**
     * The protected safety reserve. Defaults to $6 and cannot be lowered;
     * raising it is allowed but not automatic.
     */
    MODAL_PROTECTED_RESERVE_USD: z.coerce.number().positive().optional(),
    /**
     * T-022 discovery. Free-tier Gemini only; there is no paid fallback, so an
     * unset key pauses drafting instead of routing elsewhere.
     */
    GEMINI_API_KEY: z.string().min(1).optional(),
    /**
     * Free-tier Gemini model id. Must match the backend default
     * (gemini-3-flash-preview) unless the operator changes both sides. There
     * is no paid fallback; an unavailable model is reported, not replaced.
     */
    GEMINI_MODEL: z
      .string()
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9._-]{1,100}$/,
        "GEMINI_MODEL must be a model id such as gemini-3-flash-preview",
      )
      .optional(),
    /**
     * The public Client-ID of a Twitch application, used only for VOD chat
     * replay (`gql.twitch.tv/gql`). It is not a user token and carries no
     * scopes. Unset means URLs still work and chat is reported unavailable.
     */
    TWITCH_CLIENT_ID: z.string().min(1).optional(),
    /**
     * Hard kill switch for URL ingestion. The composition root still requires
     * the approved yt-dlp binary and the portable FFmpeg pair; this flag only
     * lets the operator stop even when both are present.
     */
    URL_INGESTION_ENABLED: z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
    /**
     * The operator's recorded acceptance of `GEMINI_DATA_USE_NOTICE`. Drafting
     * refuses without it: free-tier inputs may train Google's products.
     */
    GEMINI_ANALYSIS_CONSENT: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    /**
     * Operator-only V1. Registration is closed unless an invite code is set or
     * signup is explicitly opened. See `lib/pipeline/operator-access.ts`.
     */
    SIGNUP_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    /** Long random string; required for every account created on this install. */
    OPERATOR_SIGNUP_CODE: z.string().min(8).optional(),
    /**
     * Billing is optional for operator-only V1. When false, checkout and the
     * Stripe webhook are inactive and Stripe values may be empty. When true,
     * all Stripe values below are required and checked at use time.
     */
    BILLING_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    STRIPE_SECRET_KEY: z.string().optional(),
    STRIPE_SMALL_CREDIT_PACK: z.string().optional(),
    STRIPE_MEDIUM_CREDIT_PACK: z.string().optional(),
    STRIPE_LARGE_CREDIT_PACK: z.string().optional(),
    BASE_URL: z.string(),
    STRIPE_WEBHOOK_SECRET: z.string().optional(),
  },

  /**
   * Specify your client-side environment variables schema here. This way you can ensure the app
   * isn't built with invalid env vars. To expose them to the client, prefix them with
   * `NEXT_PUBLIC_`.
   */
  client: {
    // NEXT_PUBLIC_CLIENTVAR: z.string(),
    NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  },

  /**
   * You can't destruct `process.env` as a regular object in the Next.js edge runtimes (e.g.
   * middlewares) or client-side so we need to destruct manually.
   */
  runtimeEnv: {
    AUTH_SECRET: process.env.AUTH_SECRET,
    DATABASE_URL: process.env.DATABASE_URL,
    NODE_ENV: process.env.NODE_ENV,
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    AWS_REGION: process.env.AWS_REGION,
    S3_BUCKET_NAME: process.env.S3_BUCKET_NAME,
    S3_ENDPOINT: process.env.S3_ENDPOINT,
    PROCESS_VIDEO_ENDPOINT: process.env.PROCESS_VIDEO_ENDPOINT,
    PROCESS_VIDEO_ENDPOINT_AUTH: process.env.PROCESS_VIDEO_ENDPOINT_AUTH,
    FEATURE_SOURCE_V2: process.env.FEATURE_SOURCE_V2,
    WORKER_GATEWAY: process.env.WORKER_GATEWAY,
    WORKER_URL: process.env.WORKER_URL,
    WORKER_TOKEN: process.env.WORKER_TOKEN,
    MODAL_CREDIT_PERIOD_START: process.env.MODAL_CREDIT_PERIOD_START,
    MODAL_MONTHLY_CAP_USD: process.env.MODAL_MONTHLY_CAP_USD,
    MODAL_DASHBOARD_REMAINING_USD: process.env.MODAL_DASHBOARD_REMAINING_USD,
    MODAL_DASHBOARD_BALANCE_OBSERVED_AT:
      process.env.MODAL_DASHBOARD_BALANCE_OBSERVED_AT,
    MODAL_PROJECT_CEILING_USD: process.env.MODAL_PROJECT_CEILING_USD,
    MODAL_PROTECTED_RESERVE_USD: process.env.MODAL_PROTECTED_RESERVE_USD,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GEMINI_MODEL: process.env.GEMINI_MODEL,
    GEMINI_ANALYSIS_CONSENT: process.env.GEMINI_ANALYSIS_CONSENT,
    TWITCH_CLIENT_ID: process.env.TWITCH_CLIENT_ID,
    URL_INGESTION_ENABLED: process.env.URL_INGESTION_ENABLED,
    NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY:
      process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,
    SIGNUP_ENABLED: process.env.SIGNUP_ENABLED,
    OPERATOR_SIGNUP_CODE: process.env.OPERATOR_SIGNUP_CODE,
    BILLING_ENABLED: process.env.BILLING_ENABLED,
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    STRIPE_SMALL_CREDIT_PACK: process.env.STRIPE_SMALL_CREDIT_PACK,
    STRIPE_MEDIUM_CREDIT_PACK: process.env.STRIPE_MEDIUM_CREDIT_PACK,
    STRIPE_LARGE_CREDIT_PACK: process.env.STRIPE_LARGE_CREDIT_PACK,
    BASE_URL: process.env.BASE_URL,
    STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
  },
  /**
   * Run `build` or `dev` with `SKIP_ENV_VALIDATION` to skip env validation. This is especially
   * useful for Docker builds.
   */
  skipValidation: !!process.env.SKIP_ENV_VALIDATION,
  /**
   * Makes it so that empty strings are treated as undefined. `SOME_VAR: z.string()` and
   * `SOME_VAR=''` will throw an error.
   */
  emptyStringAsUndefined: true,
});
