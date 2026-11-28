"use client";

/**
 * Source review (T-024) and approval (T-025).
 *
 * The screen shows exactly what the database knows: sections, chunks and their
 * stored states. There is no percentage bar and no optimistic "done" — a chunk
 * is complete because its row says COMPLETED, and a failed chunk keeps its
 * error visible.
 *
 * Every action goes through a server action that re-reads the status and writes
 * the feedback row. A nudge needs stored word timings; when they are missing
 * the server refuses and this screen shows why.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Clock,
  Loader2,
  PauseCircle,
  Scissors,
  X,
} from "lucide-react";

import { reviewCandidate } from "~/actions/review";
import type {
  ReviewCandidateView,
  ReviewChunkView,
  ReviewSectionView,
  ReviewView,
} from "~/server/candidate-store";

import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import { Input } from "./ui/input";

function formatClock(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${minutes}:${ss}`;
}

function CandidateStatusBadge({ status }: { status: string }) {
  switch (status) {
    case "APPROVED":
      return <Badge variant="secondary">Approved</Badge>;
    case "REJECTED":
      return <Badge variant="destructive">Rejected</Badge>;
    case "RENDERED":
      return <Badge>Rendered</Badge>;
    case "RENDER_FAILED":
      return <Badge variant="destructive">Render failed</Badge>;
    default:
      return <Badge variant="outline">Proposed</Badge>;
  }
}

function SectionStateBadge({ state }: { state: string }) {
  switch (state) {
    case "attention":
      return <Badge variant="destructive">Needs attention</Badge>;
    case "review":
      return <Badge variant="secondary">Ready for review</Badge>;
    case "scanning":
      return <Badge variant="outline">Scanning</Badge>;
    case "complete-empty":
      return <Badge variant="outline">No candidates</Badge>;
    default:
      return <Badge variant="outline">Pending</Badge>;
  }
}

function ChunkStatusBadge({ status }: { status: string }) {
  if (status === "COMPLETED")
    return <Badge variant="secondary">Complete</Badge>;
  if (status === "FAILED") return <Badge variant="destructive">Failed</Badge>;
  if (status === "SKIPPED") return <Badge variant="outline">Skipped</Badge>;
  if (status === "PENDING") return <Badge variant="outline">Pending</Badge>;
  return <Badge variant="outline">{status.toLowerCase()}</Badge>;
}

function Evidence({ candidate }: { candidate: ReviewCandidateView }) {
  const entries = Object.entries(candidate.evidence).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === "string" && entry[1].trim() !== "",
  );
  if (entries.length === 0) return null;

  return (
    <dl className="text-muted-foreground mt-2 grid gap-1 text-xs">
      {entries.map(([key, value]) => (
        <div key={key} className="flex gap-2">
          <dt className="w-24 shrink-0 font-medium capitalize">
            {key.replace(/([A-Z])/g, " $1").trim()}
          </dt>
          <dd className="min-w-0 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function CandidateCard({
  candidate,
  pending,
  onAction,
}: {
  candidate: ReviewCandidateView;
  pending: boolean;
  onAction: (
    action: "approve" | "nudge" | "reject",
    bounds?: { startSec: number; endSec: number },
  ) => void;
}) {
  const [nudging, setNudging] = useState(false);
  const [startSec, setStartSec] = useState(String(candidate.effectiveStartSec));
  const [endSec, setEndSec] = useState(String(candidate.effectiveEndSec));

  const spent = candidate.status === "RENDERED";
  const failedRender = candidate.status === "RENDER_FAILED";
  const canReview = !spent && !failedRender;
  const canNudge = canReview;
  const canApprove = canReview && candidate.status !== "APPROVED";
  const canReject = canReview && candidate.status !== "REJECTED";

  const submitNudge = () => {
    const start = Number(startSec);
    const end = Number(endSec);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      return;
    }
    onAction("nudge", { startSec: start, endSec: end });
    setNudging(false);
  };

  return (
    <div className="rounded-md border p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {candidate.rank !== null && (
              <span className="text-muted-foreground text-xs font-semibold">
                #{candidate.rank}
              </span>
            )}
            <span className="font-medium">{candidate.title}</span>
            <CandidateStatusBadge status={candidate.status} />
            {candidate.hasUserBounds && <Badge variant="outline">Nudged</Badge>}
          </div>
          <p className="text-muted-foreground mt-1 text-sm">{candidate.hook}</p>
          <p className="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3 w-3" />
              {formatClock(candidate.effectiveStartSec)} –{" "}
              {formatClock(candidate.effectiveEndSec)}
            </span>
            <span>
              {(
                candidate.effectiveEndSec - candidate.effectiveStartSec
              ).toFixed(1)}
              s
            </span>
            <span>score {candidate.score.toFixed(3)}</span>
            <span>{candidate.category}</span>
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={pending || !canApprove}
            onClick={() => onAction("approve")}
          >
            <Check className="mr-1 h-3 w-3" />
            Approve
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={pending || !canNudge}
            onClick={() => setNudging((open) => !open)}
          >
            <Scissors className="mr-1 h-3 w-3" />
            Nudge
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={pending || !canReject}
            onClick={() => onAction("reject")}
          >
            <X className="mr-1 h-3 w-3" />
            Reject
          </Button>
        </div>
      </div>

      {candidate.description !== "" && (
        <p className="text-muted-foreground mt-2 text-sm">
          {candidate.description}
        </p>
      )}
      <Evidence candidate={candidate} />

      {nudging && (
        <div className="bg-muted/40 mt-3 flex flex-wrap items-end gap-2 rounded-md p-2">
          <label className="text-xs font-medium">
            Start (s)
            <Input
              className="mt-1 h-8 w-28"
              type="number"
              step="0.1"
              min="0"
              value={startSec}
              onChange={(event) => setStartSec(event.target.value)}
            />
          </label>
          <label className="text-xs font-medium">
            End (s)
            <Input
              className="mt-1 h-8 w-28"
              type="number"
              step="0.1"
              min="0"
              value={endSec}
              onChange={(event) => setEndSec(event.target.value)}
            />
          </label>
          <Button size="sm" disabled={pending} onClick={submitNudge}>
            Snap &amp; save
          </Button>
          <p className="text-muted-foreground w-full text-xs">
            Boundaries snap to the nearest stored word. A nudge resets approval,
            because the clip is no longer the one that was approved.
          </p>
        </div>
      )}

      {spent && (
        <p className="text-muted-foreground mt-2 text-xs">
          This approval has been consumed. A second render request is refused.
        </p>
      )}
      {failedRender && (
        <p className="text-muted-foreground mt-2 text-xs">
          The render failed. Re-approve explicitly before retrying; the failure
          is kept in the record.
        </p>
      )}
    </div>
  );
}

function ChunkRow({
  chunk,
  pending,
  onAction,
}: {
  chunk: ReviewChunkView;
  pending: boolean;
  onAction: (
    candidateId: string,
    action: "approve" | "nudge" | "reject",
    bounds?: { startSec: number; endSec: number },
  ) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium">Chunk {chunk.index + 1}</span>
          <span className="text-muted-foreground text-xs">
            {formatClock(chunk.startSec)} – {formatClock(chunk.endSec)}
          </span>
          <ChunkStatusBadge status={chunk.status} />
          {chunk.attempts > 0 && (
            <span className="text-muted-foreground text-xs">
              attempt {chunk.attempts}
            </span>
          )}
        </div>
        <span className="text-muted-foreground text-xs">
          {chunk.candidates.length} candidate
          {chunk.candidates.length === 1 ? "" : "s"}
        </span>
      </div>

      {chunk.lastError !== null && (
        <p className="text-destructive text-xs">{chunk.lastError}</p>
      )}

      {chunk.candidates.length === 0 ? (
        <p className="text-muted-foreground text-xs">
          No candidates from this chunk.
        </p>
      ) : (
        <div className="space-y-2">
          {chunk.candidates.map((candidate) => (
            <CandidateCard
              key={candidate.id}
              candidate={candidate}
              pending={pending}
              onAction={(action, bounds) =>
                onAction(candidate.id, action, bounds)
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SectionCard({
  section,
  pending,
  onAction,
}: {
  section: ReviewSectionView;
  pending: boolean;
  onAction: (
    candidateId: string,
    action: "approve" | "nudge" | "reject",
    bounds?: { startSec: number; endSec: number },
  ) => void;
}) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">
              Section {section.index + 1}
            </CardTitle>
            <CardDescription>
              {formatClock(section.startSec)} – {formatClock(section.endSec)}
            </CardDescription>
          </div>
          <SectionStateBadge state={section.state} />
        </div>
        <p className="text-muted-foreground text-xs">
          {section.chunksCompleted} of {section.chunksTotal} chunks complete
          {section.chunksFailed > 0
            ? ` · ${section.chunksFailed} failed`
            : ""}{" "}
          · {section.candidatesTotal} candidates · {section.approved} approved
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {section.chunks.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            No chunks have been created for this section yet.
          </p>
        ) : (
          section.chunks.map((chunk) => (
            <ChunkRow
              key={chunk.id}
              chunk={chunk}
              pending={pending}
              onAction={onAction}
            />
          ))
        )}
      </CardContent>
    </Card>
  );
}

export function SourceReview({ view }: { view: ReviewView }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  const onAction = (
    candidateId: string,
    action: "approve" | "nudge" | "reject",
    bounds?: { startSec: number; endSec: number },
  ) => {
    startTransition(async () => {
      const result = await reviewCandidate({
        candidateId,
        action,
        ...(bounds ?? {}),
      });
      if (!result.ok) {
        setMessage({ kind: "error", text: result.message });
        return;
      }
      setMessage({
        kind: "ok",
        text: result.noop
          ? "No change."
          : action === "approve"
            ? "Approved. Nothing renders until the local queue (T-027) is enabled."
            : action === "nudge"
              ? "Boundaries snapped and saved. Approval was reset."
              : "Rejected.",
      });
      router.refresh();
    });
  };

  return (
    <div className="mx-auto flex max-w-5xl flex-col space-y-6 px-4 py-8">
      <div>
        <Link
          href="/dashboard"
          className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-sm"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to sources
        </Link>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              {view.source.title ?? "Untitled source"}
            </h1>
            <p className="text-muted-foreground mt-1 text-sm">
              {view.source.kind} · {formatClock(view.source.durationSec)} ·
              target {view.source.targetClips} clips · {view.source.minClipSec}–
              {view.source.maxClipSec}s
            </p>
            {view.source.brief !== null && view.source.brief.trim() !== "" && (
              <p className="text-muted-foreground mt-1 text-sm">
                Brief: {view.source.brief}
              </p>
            )}
          </div>
          <Badge variant="outline">{view.source.status}</Badge>
        </div>
      </div>

      {view.paused !== null && (
        <div className="border-destructive/40 bg-destructive/5 flex gap-3 rounded-md border p-4">
          <PauseCircle className="text-destructive mt-0.5 h-5 w-5 shrink-0" />
          <div>
            <p className="text-sm font-medium">{view.paused.title}</p>
            <p className="text-muted-foreground mt-1 text-sm">
              {view.paused.detail}
            </p>
          </div>
        </div>
      )}

      {message !== null && (
        <div
          className={
            message.kind === "error"
              ? "border-destructive/40 bg-destructive/5 text-destructive flex gap-2 rounded-md border p-3 text-sm"
              : "flex gap-2 rounded-md border border-emerald-600/30 bg-emerald-50 p-3 text-sm text-emerald-900"
          }
        >
          {message.kind === "error" ? (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <Check className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <span>{message.text}</span>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-md border p-3">
          <p className="text-muted-foreground text-xs">Chunks complete</p>
          <p className="text-xl font-semibold">
            {view.totals.chunksCompleted}
            <span className="text-muted-foreground text-sm">
              {" "}
              / {view.totals.chunksTotal}
            </span>
          </p>
        </div>
        <div className="rounded-md border p-3">
          <p className="text-muted-foreground text-xs">Failed chunks</p>
          <p className="text-xl font-semibold">{view.totals.chunksFailed}</p>
        </div>
        <div className="rounded-md border p-3">
          <p className="text-muted-foreground text-xs">Candidates</p>
          <p className="text-xl font-semibold">{view.totals.candidatesTotal}</p>
        </div>
        <div className="rounded-md border p-3">
          <p className="text-muted-foreground text-xs">Approved</p>
          <p className="text-xl font-semibold">{view.totals.approved}</p>
        </div>
      </div>

      <p className="text-muted-foreground text-xs">
        Approval is required before rendering. A render request for anything not
        approved is refused on the server, and an approval can be consumed only
        once.
      </p>

      {view.sections.length === 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">No sections yet</CardTitle>
            <CardDescription>
              Sections appear when the source is laid out for scanning. Nothing
              is fabricated while it is pending.
            </CardDescription>
          </CardHeader>
        </Card>
      ) : (
        <div className="space-y-4">
          {view.sections.map((section) => (
            <SectionCard
              key={section.id}
              section={section}
              pending={pending}
              onAction={onAction}
            />
          ))}
        </div>
      )}

      {pending && (
        <p className="text-muted-foreground inline-flex items-center gap-2 text-xs">
          <Loader2 className="h-3 w-3 animate-spin" />
          Saving review…
        </p>
      )}
    </div>
  );
}
