/** Read-only: current upload row state, clip count, and credits. */
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();
const file = await db.uploadedFile.findUniqueOrThrow({
  where: { id: "cmwla1ahb0001vn6ootcmtma7" },
  select: {
    status: true,
    user: { select: { credits: true } },
    _count: { select: { clips: true } },
  },
});
console.log("status:", file.status, "| clips:", file._count.clips, "| credits:", file.user.credits);
await db.$disconnect();
