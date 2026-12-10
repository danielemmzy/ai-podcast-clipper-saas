"use server";

import { redirect } from "next/navigation";
import { DashboardClient } from "~/components/dashboard-client";
import { auth } from "~/server/auth";
import { listFinishedClips } from "~/server/clips-service";
import { db } from "~/server/db";

export default async function DashboardPage() {
  const session = await auth();

  if (!session?.user?.id) {
    redirect("/login");
  }

  const userData = await db.user.findUniqueOrThrow({
    where: { id: session.user.id },
    select: {
      uploadedFiles: {
        where: {
          uploaded: true,
        },
        select: {
          id: true,
          s3Key: true,
          displayName: true,
          status: true,
          createdAt: true,
          _count: {
            select: {
              clips: true,
            },
          },
        },
      },
      clips: {
        orderBy: {
          createdAt: "desc",
        },
      },
      sources: {
        orderBy: {
          createdAt: "desc",
        },
        take: 20,
        select: {
          id: true,
          kind: true,
          status: true,
          title: true,
          durationSec: true,
          createdAt: true,
        },
      },
    },
  });

  // Rendered clips are read from the pipeline's own record (a verified
  // `RenderJob`), not from the legacy `Clip` table, so a source render shows up
  // here the moment it finishes.
  const finishedClips = await listFinishedClips(
    { db },
    { userId: session.user.id },
  );

  const formattedFiles = userData.uploadedFiles.map((file) => ({
    id: file.id,
    s3Key: file.s3Key,
    filename: file.displayName ?? "Unkown filename",
    status: file.status,
    clipsCount: file._count.clips,
    createdAt: file.createdAt,
  }));

  return (
    <DashboardClient
      uploadedFiles={formattedFiles}
      sources={userData.sources}
      clips={userData.clips}
      finishedClips={finishedClips}
    />
  );
}
