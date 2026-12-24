/**
 * Provision an isolated B2 test bucket and a bucket-restricted test key.
 *
 * Requires an ACCOUNT-LEVEL Backblaze B2 key supplied only through the local
 * environment:
 *
 *   B2_ACCOUNT_KEY_ID=...
 *   B2_ACCOUNT_KEY_SECRET=...
 *
 * The account key needs `listBuckets`, `writeBuckets`, `writeKeys` (and
 * `deleteKeys`/`deleteBuckets` for later cleanup). It is never printed, logged
 * or written anywhere.
 *
 *   node --env-file-if-exists=.env.local scripts/b2-isolated-provision.ts --dry-run
 *   node --env-file-if-exists=.env.local scripts/b2-isolated-provision.ts --apply
 *
 * Apply creates one private bucket (default name aipc-isolated-test-<time>)
 * and one key restricted to that bucket, then writes B2_TEST_* values to an
 * ignored local file (default .tmp/b2-isolated-test.env) for the operator to
 * copy into .env.local. It prints no secret and never touches production.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const AUTH_URL = "https://api.backblazeb2.com/b2api/v3/b2_authorize_account";
const KEY_CAPABILITIES = [
  "listBuckets",
  "listFiles",
  "readFiles",
  "writeFiles",
  "deleteFiles",
] as const;

interface AuthResult {
  apiUrl: string;
  token: string;
  accountId: string;
  capabilities: string[] | null;
}

function short(text: string): string {
  return text.replace(/\s+/g, " ").slice(0, 240);
}

async function authorize(keyId: string, appKey: string): Promise<AuthResult> {
  const response = await fetch(AUTH_URL, {
    headers: {
      Authorization: "Basic " + Buffer.from(`${keyId}:${appKey}`).toString("base64"),
    },
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`B2 authorize failed: HTTP ${response.status} ${short(body)}`);
  }
  const parsed = JSON.parse(body) as {
    accountId?: string;
    authorizationToken?: string;
    allowed?: { capabilities?: unknown };
    apiInfo?: { storageApi?: { apiUrl?: string } };
  };
  const apiUrl = parsed.apiInfo?.storageApi?.apiUrl;
  const token = parsed.authorizationToken;
  const accountId = parsed.accountId;
  if (!apiUrl || !token || !accountId) {
    throw new Error("B2 authorize response did not contain storage API details");
  }
  const capabilities = Array.isArray(parsed.allowed?.capabilities)
    ? parsed.allowed.capabilities.filter((item): item is string => typeof item === "string")
    : null;
  return { apiUrl, token, accountId, capabilities };
}

async function call(
  auth: AuthResult,
  operation: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${auth.apiUrl}/b2api/v3/${operation}`, {
    method: "POST",
    headers: { Authorization: auth.token, "Content-Type": "application/json" },
    body: JSON.stringify({ accountId: auth.accountId, ...body }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${operation} failed: HTTP ${response.status} ${short(text)}`);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  let outPath = path.resolve(process.cwd(), "../.tmp/b2-isolated-test.env");
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--out") {
      const next = args[i + 1];
      if (!next) throw new Error("--out needs a path");
      outPath = path.resolve(process.cwd(), next);
      i += 1;
    } else if (args[i] !== "--apply" && args[i] !== "--dry-run") {
      throw new Error(`unknown argument ${JSON.stringify(args[i])}`);
    }
  }

  const keyId = (process.env.B2_ACCOUNT_KEY_ID ?? "").trim();
  const appKey = (process.env.B2_ACCOUNT_KEY_SECRET ?? "").trim();
  if (!keyId || !appKey) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          stage: "config",
          missing: [
            ...(keyId ? [] : ["B2_ACCOUNT_KEY_ID"]),
            ...(appKey ? [] : ["B2_ACCOUNT_KEY_SECRET"]),
          ],
          message:
            "An account-level B2 key is required to create the isolated bucket and restricted key. This is separate from the read-only production key.",
        },
        null,
        2,
      ),
    );
    return 2;
  }

  const auth = await authorize(keyId, appKey);
  const required = ["listBuckets", "writeBuckets", "writeKeys"];
  const missingCapabilities =
    auth.capabilities === null
      ? []
      : required.filter((cap) => !auth.capabilities!.includes(cap));
  if (missingCapabilities.length > 0) {
    console.error(
      JSON.stringify(
        { ok: false, stage: "permissions", missingCapabilities, required },
        null,
        2,
      ),
    );
    return 3;
  }

  const existing = await call(auth, "b2_list_buckets", {});
  const existingNames = new Set(
    Array.isArray(existing.buckets)
      ? (existing.buckets as Array<{ bucketName?: unknown }>).map((b) => String(b.bucketName ?? ""))
      : [],
  );
  const prodBucket = (process.env.S3_BUCKET_NAME ?? "").trim();
  const bucketName =
    (process.env.B2_TEST_BUCKET_NAME ?? "").trim() ||
    `aipc-isolated-test-${Date.now().toString(36)}`;
  if (bucketName === prodBucket) {
    console.error("B2_TEST_BUCKET_NAME must not equal the production bucket");
    return 2;
  }

  if (!apply) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          stage: "dry-run",
          applied: false,
          bucketName,
          bucketExists: existingNames.has(bucketName),
          wouldCreateBucket: !existingNames.has(bucketName),
          keyCapabilities: KEY_CAPABILITIES,
          outputPath: outPath,
          note: "re-run with --apply to create the isolated bucket and restricted key",
        },
        null,
        2,
      ),
    );
    return 0;
  }

  let bucketId: string | undefined;
  if (existingNames.has(bucketName)) {
    const listed = await call(auth, "b2_list_buckets", { bucketName });
    const found = (listed.buckets as Array<{ bucketId?: string }> | undefined)?.[0];
    bucketId = found?.bucketId;
  } else {
    const created = await call(auth, "b2_create_bucket", {
      bucketName,
      bucketType: "allPrivate",
    });
    bucketId = typeof created.bucketId === "string" ? created.bucketId : undefined;
  }
  if (!bucketId) throw new Error("could not resolve the isolated bucket id");

  const key = await call(auth, "b2_create_key", {
    keyName: `aipc-isolated-test-${Date.now().toString(36)}`,
    capabilities: [...KEY_CAPABILITIES],
    bucketId,
  });
  const accessKeyId = typeof key.applicationKeyId === "string" ? key.applicationKeyId : "";
  const secretAccessKey = typeof key.applicationKey === "string" ? key.applicationKey : "";
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("b2_create_key response did not include the isolated key");
  }

  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    [
      "# Isolated B2 test resources. Copy these three lines into .env.local; do not commit.",
      `B2_TEST_BUCKET_NAME=${bucketName}`,
      `B2_TEST_ACCESS_KEY_ID=${accessKeyId}`,
      `B2_TEST_SECRET_ACCESS_KEY=${secretAccessKey}`,
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o600 },
  );
  try {
    chmodSync(outPath, 0o600);
  } catch {
    // Windows may ignore POSIX mode; the file is still local and git-ignored.
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        stage: "applied",
        applied: true,
        bucketName,
        bucketId,
        keyCapabilities: KEY_CAPABILITIES,
        outputPath: outPath,
        variablesWritten: ["B2_TEST_BUCKET_NAME", "B2_TEST_ACCESS_KEY_ID", "B2_TEST_SECRET_ACCESS_KEY"],
        note: "copy the three variables into .env.local securely, then delete the output file",
      },
      null,
      2,
    ),
  );
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(
      JSON.stringify({
        ok: false,
        message: error instanceof Error ? short(error.message) : "provisioning failed",
      }),
    );
    process.exit(1);
  },
);
