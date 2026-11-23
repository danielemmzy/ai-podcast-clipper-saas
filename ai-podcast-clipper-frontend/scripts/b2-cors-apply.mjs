/**
 * Adds s3_put to the bucket's B2-native CORS rules (B2 rejects the S3
 * PutBucketCors call when native rules exist, so we use b2_update_bucket).
 *
 *   node --env-file=.env.local scripts/b2-cors-apply.mjs
 */
const keyId = process.env.AWS_ACCESS_KEY_ID;
const appKey = process.env.AWS_SECRET_ACCESS_KEY;

const authRes = await fetch("https://api.backblazeb2.com/b2api/v3/b2_authorize_account", {
  headers: { Authorization: "Basic " + Buffer.from(`${keyId}:${appKey}`).toString("base64") },
});
if (!authRes.ok) throw new Error(`authorize failed: ${authRes.status} ${(await authRes.text()).slice(0, 200)}`);
const auth = await authRes.json();

const apiUrl = auth.apiInfo.storageApi.apiUrl;
const token = auth.authorizationToken;
const accountId = auth.accountId;
const bucketId = auth.apiInfo.storageApi.bucketId;
const bucketName = auth.apiInfo.storageApi.bucketName;

async function call(op, body = {}) {
  const res = await fetch(`${apiUrl}/b2api/v3/${op}`, {
    method: "POST",
    headers: { Authorization: token, "Content-Type": "application/json" },
    body: JSON.stringify({ accountId, bucketId, ...body }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${op} failed: ${res.status} ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

const before = await call("b2_list_buckets", { bucketName });
const bucket = before.buckets?.[0] ?? before.buckets?.[0];
console.log("before corsRules:", JSON.stringify(bucket?.corsRules ?? []));

const corsRules = [
  {
    corsRuleName: "local-dev",
    allowedOrigins: ["http://localhost:3000"],
    allowedOperations: ["s3_get", "s3_head", "s3_put"],
    allowedHeaders: ["*"],
    exposeHeaders: ["ETag"],
    maxAgeSeconds: 3600,
  },
];

const after = await call("b2_update_bucket", { corsRules });
console.log("after  corsRules:", JSON.stringify(after.corsRules ?? []));
console.log("bucket:", bucketName);
