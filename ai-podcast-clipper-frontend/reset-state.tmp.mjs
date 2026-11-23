/**
 * Restores a clean pre-run state: no clip rows, credits untouched, upload
 * back to `queued`, and only original.mp4 under the S3 prefix.
 * Prints what it changed.
 */
import { PrismaClient } from "@prisma/client";
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand } from "@aws-sdk/client-s3";

const uploadedFileId = "cmwla1ahb0001vn6ootcmtma7";
const db = new PrismaClient();

const before = await db.uploadedFile.findUniqueOrThrow({
  where: { id: uploadedFileId },
  select: { status: true, s3Key: true, user: { select: { credits: true } }, _count: { select: { clips: true } } },
});
console.log("before:", before.status, "| clips:", before._count.clips, "| credits:", before.user.credits);

const del = await db.clip.deleteMany({ where: { uploadedFileId } });
const file = await db.uploadedFile.update({
  where: { id: uploadedFileId },
  data: { status: "queued", uploaded: true },
  select: { status: true, s3Key: true },
});
console.log("clip rows deleted:", del.count, "| status:", file.status);

const endpoint = process.env.S3_ENDPOINT;
const s3 = new S3Client({
  region: process.env.AWS_REGION,
  credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY },
  ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
});
const Bucket = process.env.S3_BUCKET_NAME;
const prefix = file.s3Key.split("/")[0];
const listed = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: `${prefix}/` }));
const extra = (listed.Contents ?? []).map((o) => o.Key).filter((k) => k && !k.endsWith("original.mp4"));
if (extra.length) {
  const r = await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: extra.map((Key) => ({ Key })), Quiet: true } }));
  console.log("deleted stray objects:", extra.map((k) => k.split("/").pop()).join(", "), "| errors:", r.Errors?.length ?? 0);
}
const after = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: `${prefix}/` }));
console.log("prefix now:", (after.Contents ?? []).map((o) => `${o.Key.split("/").pop()} ${o.Size}B`).join(", "));

await db.$disconnect();
