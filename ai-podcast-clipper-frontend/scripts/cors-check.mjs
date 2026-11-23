/**
 * Checks whether the bucket allows a browser PUT from http://localhost:3000.
 *
 *   node --env-file=.env.local scripts/cors-check.mjs
 *
 * "CORS: READY" = the B2 bucket has a matching CORS rule.
 * "CORS: STILL MISSING" = browser uploads will fail with a 403 on preflight.
 */
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const endpoint = process.env.S3_ENDPOINT;
const client = new S3Client({
  region: process.env.AWS_REGION,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  },
  ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
});

const url = await getSignedUrl(
  client,
  new PutObjectCommand({
    Bucket: process.env.S3_BUCKET_NAME,
    Key: "local-check/cors.txt",
    ContentType: "text/plain",
  }),
  { expiresIn: 120 },
);

const pre = await fetch(url, {
  method: "OPTIONS",
  headers: {
    Origin: "http://localhost:3000",
    "Access-Control-Request-Method": "PUT",
    "Access-Control-Request-Headers": "content-type",
  },
});

console.log("OPTIONS preflight ->", pre.status);
console.log("  allow-origin :", pre.headers.get("access-control-allow-origin") ?? "(none)");
console.log("  allow-method :", pre.headers.get("access-control-allow-methods") ?? "(none)");
console.log("  allow-headers:", pre.headers.get("access-control-allow-headers") ?? "(none)");
console.log(pre.status === 200 ? "CORS: READY for browser uploads" : "CORS: STILL MISSING");
