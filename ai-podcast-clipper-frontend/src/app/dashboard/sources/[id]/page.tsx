import { notFound, redirect } from "next/navigation";

import { SourceReview } from "~/components/source-review";
import { auth } from "~/server/auth";
import { createPrismaCandidateStore } from "~/server/candidate-store";
import { db } from "~/server/db";
import { createPrismaRetentionStore } from "~/server/retention-store";
import { createStorageGuardService } from "~/server/storage-guard-service";
import { createPrismaStorageUsage } from "~/server/storage-usage";

export const dynamic = "force-dynamic";

export default async function SourceReviewPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/login");
  }

  const { id } = await params;
  const view = await createPrismaCandidateStore(db).listReview({
    sourceId: id,
    userId: session.user.id,
  });

  if (view === null) {
    notFound();
  }

  // Account-wide storage is reported before any upload and shown beside the
  // retention controls, so the operator sees the 10 GB allowance in context.
  const storage = await createStorageGuardService({
    usage: createPrismaStorageUsage(db),
    retention: createPrismaRetentionStore(db),
  }).check({ userId: session.user.id });

  return <SourceReview view={view} storage={storage} />;
}
