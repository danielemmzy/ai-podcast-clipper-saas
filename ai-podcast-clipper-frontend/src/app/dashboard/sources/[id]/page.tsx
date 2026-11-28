import { notFound, redirect } from "next/navigation";

import { SourceReview } from "~/components/source-review";
import { auth } from "~/server/auth";
import { createPrismaCandidateStore } from "~/server/candidate-store";
import { db } from "~/server/db";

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

  return <SourceReview view={view} />;
}
