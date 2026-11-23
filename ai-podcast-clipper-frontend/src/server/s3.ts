import { S3Client } from "@aws-sdk/client-s3";
import { env } from "~/env";

/**
 * Shared S3 client so every server action targets the same bucket.
 *
 * Works with AWS S3 and S3-compatible providers (Backblaze B2, Cloudflare R2,
 * MinIO). `S3_ENDPOINT` is only set for non-AWS providers; B2 requires
 * path-style addressing, so it is enabled whenever an endpoint is configured.
 */
export const s3Client = new S3Client({
  region: env.AWS_REGION,
  credentials: {
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
  },
  ...(env.S3_ENDPOINT
    ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true }
    : {}),
});

export const s3Bucket = env.S3_BUCKET_NAME;
