/**
 * Pulls every real clip for the run back out of B2, probes it with ffmpeg,
 * and grabs a frame for visual inspection of the vertical crop + subtitles.
 * Prints only structural metadata (no signed URLs).
 */
import { PrismaClient } from "@prisma/client";
import { S3Client, ListObjectsV2Command, GetObjectCommand } from "@aws-sdk/client-s3";
import { createWriteStream, mkdirSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";

const uploadedFileId = "cmwla1ahb0001vn6ootcmtma7";
const outDir = path.join(process.env.TEMP, "opencode", "clips");
mkdirSync(outDir, { recursive: true });

const ffmpeg = String.raw`C:\Users\SAMSUNG\Documents\ai-podcast-clipper-saas\ai-podcast-clipper-backend\.venv\Lib\site-packages\imageio_ffmpeg\binaries\ffmpeg-win-x86_64-v9.0.2.exe`;

const db = new PrismaClient();
const file = await db.uploadedFile.findUniqueOrThrow({
  where: { id: uploadedFileId },
  select: {
    status: true,
    s3Key: true,
    user: { select: { credits: true, email: true } },
    clips: { select: { id: true, s3Key: true } },
    _count: { select: { clips: true } },
  },
});
console.log("status:", file.status, "| clip rows:", file._count.clips, "| credits:", file.user.credits);

const endpoint = process.env.S3_ENDPOINT;
const s3 = new S3Client({
  region: process.env.AWS_REGION,
  credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY },
  ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
});
const Bucket = process.env.S3_BUCKET_NAME;
const prefix = file.s3Key.split("/")[0];

const listed = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: `${prefix}/` }));
const objects = (listed.Contents ?? []).map((o) => ({ key: o.Key, size: o.Size }));
console.log("B2 objects:", objects.map((o) => `${o.key.split("/").pop()} ${o.size}B`).join(", "));

const clips = objects.filter((o) => o.key && /clip_\d+\.mp4$/.test(o.key));
for (const obj of clips) {
  const local = path.join(outDir, path.basename(obj.key));
  const res = await s3.send(new GetObjectCommand({ Bucket, Key: obj.key }));
  await pipeline(res.Body, createWriteStream(local));

  const probe = spawnSync(ffmpeg, ["-hide_banner", "-i", local, "-f", "null", "-"], { encoding: "utf8" });
  const text = `${probe.stderr ?? ""}`;
  const video = text.split("\n").find((l) => l.includes("Video: h264"))?.trim() ?? "(no video line)";
  const audio = text.split("\n").find((l) => l.includes("Audio: aac"))?.trim() ?? "(no audio line)";
  const dur = text.split("\n").find((l) => l.includes("Duration:"))?.trim() ?? "(no duration)";
  const frames = text.split("\n").filter((l) => l.includes("frame=")).pop()?.trim() ?? "";

  console.log(`\n${path.basename(obj.key)} -> ${local}`);
  console.log("  ", dur);
  console.log("  ", video.replace(/^Stream #\S+\s*/, ""));
  console.log("  ", audio.replace(/^Stream #\S+\s*/, ""));
  console.log("  ", frames);

  // One frame near 6s, scaled down just for viewing.
  const frame = path.join(outDir, `${path.basename(obj.key, ".mp4")}-frame.jpg`);
  spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-ss", "6", "-i", local, "-frames:v", "1", "-q:v", "3", frame], { encoding: "utf8" });
  console.log("   frame:", frame);
}

await db.$disconnect();
