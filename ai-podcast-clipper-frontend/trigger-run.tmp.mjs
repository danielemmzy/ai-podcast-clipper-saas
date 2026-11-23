/**
 * Sends exactly one `process-video-events` event for the existing upload row
 * to the local Inngest dev server. Prints only ids and row state.
 */
import { PrismaClient } from "@prisma/client";

const uploadedFileId = "cmwla1ahb0001vn6ootcmtma7";
const db = new PrismaClient();

const file = await db.uploadedFile.findUniqueOrThrow({
  where: { id: uploadedFileId },
  select: {
    id: true,
    userId: true,
    s3Key: true,
    status: true,
    uploaded: true,
    user: { select: { email: true, credits: true } },
    _count: { select: { clips: true } },
  },
});

console.log("row:", file.id);
console.log("status:", file.status, "| uploaded:", file.uploaded, "| clips:", file._count.clips);
console.log("user:", file.user.email, "| credits:", file.user.credits);
console.log("s3Key:", file.s3Key);

const health = await fetch("http://localhost:8288/", { signal: AbortSignal.timeout(8000) });
console.log("inngest dev:", health.status);
if (!health.ok) throw new Error("Inngest dev server not reachable");

const res = await fetch("http://localhost:8288/e/local-dev", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    name: "process-video-events",
    data: { uploadedFileId: file.id, userId: file.userId },
  }),
  signal: AbortSignal.timeout(15000),
});

const body = await res.text();
console.log("send:", res.status, body.slice(0, 300));

await db.$disconnect();
