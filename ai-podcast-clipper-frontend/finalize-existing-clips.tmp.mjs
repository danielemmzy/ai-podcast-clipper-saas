/**
 * Completes the pipeline's own tail steps for clips that already exist in B2.
 *
 * Why this exists: the GPU stage was executed by calling the Modal endpoint
 * directly (HTTP 200, 204 s) because the local Inngest dev server cuts
 * `step.fetch` with 408 when the call is held open that long. The clips are
 * real pipeline output; only the bookkeeping steps never ran.
 *
 * This mirrors `create-clips-in-db` -> `deduct-credits` -> `status=processed`
 * exactly: clip keys come from a B2 prefix listing (never from a literal list),
 * and credits drop by min(credits, clipsFound). Idempotent: re-running will not
 * duplicate clip rows.
 */
import { PrismaClient } from "@prisma/client";
import { S3Client, ListObjectsV2Command } from "@aws-sdk/client-s3";

const UPLOAD_ID = "cmwla1ahb0001vn6ootcmtma7";

const s3 = new S3Client({
  region: process.env.AWS_REGION,
  endpoint: process.env.S3_ENDPOINT,
  forcePathStyle: Boolean(process.env.S3_ENDPOINT),
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  },
});

const prisma = new PrismaClient();

try {
  const upload = await prisma.uploadedFile.findUniqueOrThrow({
    where: { id: UPLOAD_ID },
    include: { user: true, clips: true },
  });

  const prefix = upload.s3Key.split("/")[0] + "/";
  const listed = await s3.send(
    new ListObjectsV2Command({ Bucket: process.env.S3_BUCKET_NAME, Prefix: prefix })
  );

  const keys = (listed.Contents ?? [])
    .map((o) => o.Key)
    .filter((k) => k && k.startsWith(prefix) && k.endsWith(".mp4") && !k.endsWith("original.mp4"));

  console.log(`B2 ${prefix} -> ${keys.length} clip object(s)`);
  for (const k of keys) console.log(`  ${k}`);

  if (keys.length === 0) throw new Error("no clip objects found - refusing to touch credits");

  const existing = new Set(upload.clips.map((c) => c.s3Key));
  const missing = keys.filter((k) => !existing.has(k));

  if (missing.length > 0) {
    await prisma.clip.createMany({
      data: missing.map((s3Key) => ({ s3Key, uploadedFileId: upload.id, userId: upload.userId })),
    });
    console.log(`created ${missing.length} clip row(s)`);
  } else {
    console.log("clip rows already present - nothing to create");
  }

  const credits = upload.user.credits;
  const deduct = Math.min(credits, keys.length);
  if (deduct > 0) {
    await prisma.user.update({
      where: { id: upload.userId },
      data: { credits: { decrement: deduct } },
    });
  }
  console.log(`credits: ${credits} -> ${credits - deduct} (deducted ${deduct})`);

  await prisma.uploadedFile.update({ where: { id: upload.id }, data: { status: "processed" } });

  const after = await prisma.uploadedFile.findUniqueOrThrow({
    where: { id: UPLOAD_ID },
    include: { clips: true, user: true },
  });
  console.log(
    `final: status=${after.status} | clips=${after.clips.length} | credits=${after.user.credits}`
  );
} finally {
  await prisma.$disconnect();
}
