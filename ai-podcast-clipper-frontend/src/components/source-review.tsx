"use client";

/**
 * Source review (T-024), approval (T-025) and local rendering (T-027).
 *
 * The screen shows exactly what the database knows: sections, chunks and their
 * stored states. There is no percentage bar and no optimistic "done" — a chunk
 * is complete because its row says COMPLETED, and a failed chunk keeps its
 * error visible.
 *
 * Every action goes through a server action that re-reads the status and writes
 * the feedback row. A nudge needs stored word timings; when they are missing
 * the server refuses and this screen shows why.
 *
 * Rendering is deliberately explicit: approving does not render. `Render clip`
 * runs the preflight and then the queue, and a refusal there leaves the
 * approval in place so the operator can fix the environment and try again.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Clock,
  Film,
  HardDrive,
  Headphones,
  Layers,
  ListChecks,
  Loader2,
  PauseCircle,
  Pencil,
  Play,
  RefreshCw,
  Scissors,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";

import { retrySourceDrafting } from "~/actions/draft";
import { getCandidatePlaybackUrl, getSourcePreviewUrl } from "~/actions/playback";
import {
  previewRetention,
  runRetention,
  type RetentionPreviewActionResult,
} from "~/actions/retention";
import { enqueueRender, runRenderQueue } from "~/actions/render";
import { editCandidate, reviewCandidate } from "~/actions/review";
import { retryFailedChunks, startSourceScan } from "~/actions/scan";
import { rerankFromStoredEvidence } from "~/actions/second-pass";
import { formatBytes } from "~/lib/pipeline/disk";
import {
  EDIT_DESCRIPTION_MAX,
  EDIT_TITLE_MAX,
} from "~/lib/pipeline/review";
import { cn } from "~/lib/utils";
import type {
  ReviewCandidateView,
  ReviewChunkView,
  ReviewRenderJobView,
  ReviewSectionView,
  ReviewView,
} from "~/server/candidate-store";
import type { StorageCheckResult } from "~/server/storage-guard-service";

import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import { EmptyState } from "./ui/empty-state";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

type CandidateAction = "approve" | "nudge" | "reject";

/** A partial text correction; only changed fields are sent. */
type CandidateEdit = { title?: string; description?: string };

/** The card-local handler: the candidate id is already bound by the caller. */
type CardActionHandler = (
  action: CandidateAction,
  bounds?: { startSec: number; endSec: number },
  reason?: string,
) => void;

/** The source-level handler, threaded down through sections and chunks. */
type CandidateActionHandler = (
  candidateId: string,
  action: CandidateAction,
  bounds?: { startSec: number; endSec: number },
  reason?: string,
) => void;

type CandidateEditHandler = (
  candidateId: string,
  edit: CandidateEdit,
) => Promise<boolean>;

function formatUtc(iso: string | null): string {
  if (iso === null) return "—";
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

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

function SourceStatusBadge({ status }: { status: string }) {
  switch (status) {
    case "REVIEW":
      return <Badge variant="warning">In review</Badge>;
    case "DONE":
      return <Badge variant="success">Done</Badge>;
    case "PAUSED_QUOTA":
      return <Badge variant="destructive">Paused · quota</Badge>;
    case "PAUSED_APPROVAL":
      return <Badge variant="warning">Awaiting approval</Badge>;
    case "SCANNING":
      return (
        <Badge variant="info">
          <span
            aria-hidden="true"
            className="animate-pulse-soft bg-info size-1.5 rounded-full"
          />
          Scanning
        </Badge>
      );
    case "RENDERING":
      return (
        <Badge variant="info">
          <span
            aria-hidden="true"
            className="animate-pulse-soft bg-info size-1.5 rounded-full"
          />
          Rendering
        </Badge>
      );
    case "FAILED":
      return <Badge variant="destructive">Failed</Badge>;
    case "READY":
      return <Badge variant="info">Ready</Badge>;
    case "PROBING":
      return <Badge variant="outline">Probing</Badge>;
    default:
      return <Badge variant="outline">Created</Badge>;
  }
}

function CandidateStatusBadge({
  status,
  render,
}: {
  status: string;
  render: ReviewRenderJobView | null;
}) {
  switch (status) {
    case "APPROVED":
      return <Badge variant="info">Approved</Badge>;
    case "REJECTED":
      return <Badge variant="destructive">Rejected</Badge>;
    case "RENDERED":
      // The candidate status means "approval consumed"; the job says what
      // actually happened, so a queued clip is never shown as rendered.
      if (render?.status === "DONE")
        return <Badge variant="success">Rendered</Badge>;
      if (render?.status === "RENDERING")
        return (
          <Badge variant="info">
            <span
              aria-hidden="true"
              className="animate-pulse-soft bg-info size-1.5 rounded-full"
            />
            Rendering
          </Badge>
        );
      if (render?.status === "QUEUED")
        return <Badge variant="outline">Queued</Badge>;
      return <Badge variant="secondary">Approved (consumed)</Badge>;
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
      return <Badge variant="warning">Ready for review</Badge>;
    case "scanning":
      return (
        <Badge variant="info">
          <span
            aria-hidden="true"
            className="animate-pulse-soft bg-info size-1.5 rounded-full"
          />
          Scanning
        </Badge>
      );
    case "complete-empty":
      return <Badge variant="outline">No candidates</Badge>;
    default:
      return <Badge variant="outline">Pending</Badge>;
  }
}

function ChunkStatusBadge({ status }: { status: string }) {
  if (status === "COMPLETED") return <Badge variant="success">Complete</Badge>;
  if (status === "FAILED") return <Badge variant="destructive">Failed</Badge>;
  if (status === "SKIPPED") return <Badge variant="outline">Skipped</Badge>;
  if (status === "PENDING") return <Badge variant="outline">Pending</Badge>;
  return <Badge variant="outline">{status.toLowerCase()}</Badge>;
}

function RankChip({ rank }: { rank: number | null }) {
  if (rank === null) return null;
  return (
    <span
      className={cn(
        "numeric inline-flex h-6 min-w-6 items-center justify-center rounded-md border px-1.5 font-mono text-[11px] font-semibold",
        rank === 1
          ? "border-primary/40 bg-primary-soft text-primary shadow-[0_0_22px_-8px_oklch(0.8_0.135_78/0.9)]"
          : "border-border bg-surface-2 text-muted-foreground",
      )}
      aria-label={`Rank ${rank}`}
    >
      #{rank}
    </span>
  );
}

function Metric({
  icon: Icon,
  label,
  value,
  hint,
  tone,
}: {
  icon: typeof Layers;
  label: string;
  value: string;
  hint: string;
  tone: "primary" | "info" | "success" | "warning";
}) {
  const toneClass = {
    primary: "border-primary/25 bg-primary-soft text-primary",
    info: "border-info/25 bg-info/10 text-info",
    success: "border-success/25 bg-success/10 text-success",
    warning: "border-warning/25 bg-warning/10 text-warning",
  }[tone];

  return (
    <div className="panel relative overflow-hidden rounded-2xl p-4">
      <div className="flex items-start justify-between gap-2">
        <p className="text-muted-foreground text-[10px] font-medium tracking-[0.14em] uppercase">
          {label}
        </p>
        <span
          className={`flex size-8 shrink-0 items-center justify-center rounded-lg border ${toneClass}`}
        >
          <Icon className="size-3.5" aria-hidden="true" />
        </span>
      </div>
      <p className="numeric text-foreground mt-2 text-2xl font-semibold tracking-tight">
        {value}
      </p>
      <p className="text-muted-foreground mt-0.5 text-[11px]">{hint}</p>
    </div>
  );
}

function Evidence({ candidate }: { candidate: ReviewCandidateView }) {
  const entries = Object.entries(candidate.evidence).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === "string" && entry[1].trim() !== "",
  );
  if (entries.length === 0) return null;

  return (
    <dl className="border-border/70 mt-3 grid grid-cols-1 gap-x-4 gap-y-1.5 rounded-lg border bg-[oklch(0_0_0/0.16)] p-2.5 text-[11px] sm:grid-cols-2">
      {entries.map(([key, value]) => (
        <div key={key} className="flex min-w-0 gap-2">
          <dt className="text-muted-foreground w-20 shrink-0 font-medium capitalize">
            {key.replace(/([A-Z])/g, " $1").trim()}
          </dt>
          <dd className="text-foreground/85 min-w-0 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * Play a rendered clip from a short-lived signed URL.
 *
 * Nothing is fetched until the operator asks: the URL is minted on demand and
 * expires, so a clip object that has since been removed surfaces as a clear
 * error instead of a silent broken player.
 */
/**
 * Play the source around this candidate, before it is rendered.
 *
 * The signed URL is minted on click, never on page load: a page with forty
 * candidates would otherwise create forty signatures nobody uses. Media
 * fragments (`#t=start,end`) do the seeking, so no second copy is transcoded.
 */
function SourcePreview({ candidate }: { candidate: ReviewCandidateView }) {
  const [pending, startTransition] = useTransition();
  const [preview, setPreview] = useState<{
    url: string;
    startSec: number;
    endSec: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    startTransition(async () => {
      const result = await getSourcePreviewUrl(candidate.id);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setError(null);
      setPreview({
        url: `${result.url}#t=${result.startSec},${result.endSec}`,
        startSec: result.startSec,
        endSec: result.endSec,
      });
    });
  };

  return (
    <div className="mt-2">
      {preview === null ? (
        <Button size="sm" variant="ghost" disabled={pending} onClick={load}>
          {pending ? (
            <Loader2 className="animate-spin" aria-hidden="true" />
          ) : (
            <Headphones aria-hidden="true" />
          )}
          Preview source
        </Button>
      ) : (
        <div className="border-border mt-1 rounded-lg border bg-black/40 p-2">
          <video
            src={preview.url}
            controls
            autoPlay
            playsInline
            preload="metadata"
            className="w-full max-w-md rounded border border-border"
          />
          <p className="text-muted-foreground mt-1 text-[11px]">
            Source {preview.startSec.toFixed(1)}–{preview.endSec.toFixed(1)} s.
            Seek within the player; the link expires in an hour.
          </p>
        </div>
      )}
      {error !== null && (
        <p role="alert" className="text-destructive mt-1 text-[11px]">
          {error}
        </p>
      )}
    </div>
  );
}

function ClipPlayback({ candidateId }: { candidateId: string }) {
  const [pending, startTransition] = useTransition();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    startTransition(async () => {
      const result = await getCandidatePlaybackUrl(candidateId);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setError(null);
      setUrl(result.url);
    });
  };

  if (url !== null) {
    return (
      <video
        src={url}
        controls
        playsInline
        preload="metadata"
        className="border-border mt-2 w-full max-w-xs rounded-lg border bg-black"
      />
    );
  }

  return (
    <div className="mt-2">
      <Button size="sm" variant="outline" disabled={pending} onClick={load}>
        {pending ? (
          <Loader2 className="animate-spin" aria-hidden="true" />
        ) : (
          <Play aria-hidden="true" />
        )}
        Play clip
      </Button>
      {error !== null && (
        <p role="alert" className="text-destructive mt-1 text-[11px]">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * What the newest render job says, verbatim.
 *
 * The candidate status means "approval consumed"; only the job knows whether
 * the clip is queued, rendering, uploaded or failed. A queued clip is never
 * shown as rendered.
 */
function RenderJobStatus({
  render,
  candidateId,
}: {
  render: ReviewRenderJobView | null;
  candidateId: string;
}) {
  if (render === null) return null;

  if (render.status === "DONE") {
    return (
      <div className="border-success/25 bg-success/8 mt-3 rounded-lg border p-2.5 text-[11px]">
        <p className="text-success inline-flex items-center gap-1.5 font-medium">
          <Check className="size-3" aria-hidden="true" />
          Rendered and uploaded
        </p>
        {render.completedAt !== null && (
          <p className="text-muted-foreground mt-1">
            Finished {render.completedAt.slice(0, 16).replace("T", " ")} UTC
          </p>
        )}
        <ClipPlayback candidateId={candidateId} />
      </div>
    );
  }

  if (render.status === "FAILED") {
    return (
      <div className="border-destructive/30 bg-destructive/8 mt-3 rounded-lg border p-2.5 text-[11px]">
        <p className="text-destructive inline-flex items-center gap-1.5 font-medium">
          <AlertTriangle className="size-3" aria-hidden="true" />
          Render failed
          {render.attempts > 0
            ? ` after ${render.attempts} attempt${render.attempts === 1 ? "" : "s"}`
            : ""}
        </p>
        {render.error !== null && (
          <p className="text-foreground/80 mt-1 break-words">{render.error}</p>
        )}
        <p className="text-muted-foreground mt-1">
          The queue does not retry a failed clip. Re-approve it to queue a fresh
          render.
        </p>
      </div>
    );
  }

  return (
    <div className="border-border bg-surface-2/50 text-muted-foreground mt-3 flex items-start gap-2 rounded-lg border p-2.5 text-[11px]">
      <Loader2
        className="text-info mt-0.5 size-3 shrink-0 animate-spin"
        aria-hidden="true"
      />
      <span>
        {render.status === "RENDERING"
          ? "Rendering on this machine. The queue runs one clip at a time."
          : "Queued. Run the queue to render it; the job survives a restart."}
      </span>
    </div>
  );
}

function CandidateCard({
  candidate,
  pending,
  onAction,
  onEdit,
  onRender,
}: {
  candidate: ReviewCandidateView;
  pending: boolean;
  onAction: CardActionHandler;
  onEdit: (edit: CandidateEdit) => Promise<boolean>;
  onRender: (candidateId: string) => void;
}) {
  const [nudging, setNudging] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState("");
  const [editTitle, setEditTitle] = useState(candidate.title);
  const [editDescription, setEditDescription] = useState(candidate.description);
  const [startSec, setStartSec] = useState(String(candidate.effectiveStartSec));
  const [endSec, setEndSec] = useState(String(candidate.effectiveEndSec));

  const spent = candidate.status === "RENDERED";
  const failedRender = candidate.status === "RENDER_FAILED";
  // A failed render is reviewable again: re-approving is the only way to get a
  // fresh approval, and the render gate refuses the candidate until then.
  const canReview = !spent;
  // Mirrors `assertReviewable`: a nudge is only legal from these states.
  const canNudge =
    candidate.status === "PROPOSED" ||
    candidate.status === "APPROVED" ||
    candidate.status === "RENDER_FAILED";
  const canApprove = canReview && candidate.status !== "APPROVED";
  const canReject = canReview && candidate.status !== "REJECTED";
  // Once the approval is claimed the clip exists; a different title belongs to
  // a new candidate, not a silent relabel of a finished render.
  const canEdit = canReview;
  const canRender = candidate.status === "APPROVED" && !pending;
  const render = candidate.render;

  const openEditor = () => {
    setEditTitle(candidate.title);
    setEditDescription(candidate.description);
    setEditing((open) => !open);
  };

  const submitEdit = async () => {
    const title = editTitle.trim();
    const description = editDescription.trim();
    // Nothing changed: close the form rather than asking the server to write a
    // no-op edit.
    if (title === candidate.title && description === candidate.description) {
      setEditing(false);
      return;
    }
    // Keep the form open with the typed text until the server confirms. A
    // refused edit (for example a conflict) must not make the operator retype.
    const saved = await onEdit({
      ...(title === candidate.title ? {} : { title }),
      ...(description === candidate.description ? {} : { description }),
    });
    if (saved) setEditing(false);
  };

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
    <article className="group border-border bg-surface-2/30 hover:border-border-strong hover:bg-surface-2/50 relative rounded-xl border p-3.5 transition-[border-color,background-color] duration-200">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <RankChip rank={candidate.rank} />
            <h2 className="text-foreground text-sm font-semibold tracking-tight">
              {candidate.title}
            </h2>
            <CandidateStatusBadge status={candidate.status} render={render} />
            {candidate.hasUserBounds && <Badge variant="outline">Nudged</Badge>}
          </div>
          <p className="text-muted-foreground mt-1.5 text-sm leading-relaxed">
            {candidate.hook}
          </p>
          <div className="text-muted-foreground mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="numeric border-border bg-surface-2 inline-flex items-center gap-1 rounded-md border px-2 py-0.5">
              <Clock className="size-3" aria-hidden="true" />
              {formatClock(candidate.effectiveStartSec)} –{" "}
              {formatClock(candidate.effectiveEndSec)}
            </span>
            <span className="numeric border-border bg-surface-2 rounded-md border px-2 py-0.5">
              {(
                candidate.effectiveEndSec - candidate.effectiveStartSec
              ).toFixed(1)}
              s
            </span>
            <span className="numeric border-primary/25 bg-primary-soft text-primary rounded-md border px-2 py-0.5 font-medium">
              score {candidate.score.toFixed(3)}
            </span>
            <span className="border-border bg-surface-2 rounded-md border px-2 py-0.5">
              {candidate.category}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            disabled={pending || !canApprove}
            onClick={() => onAction("approve")}
          >
            <Check aria-hidden="true" />
            {failedRender ? "Re-approve" : "Approve"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={pending || !canNudge}
            onClick={() => setNudging((open) => !open)}
          >
            <Scissors aria-hidden="true" />
            Nudge
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={pending || !canEdit}
            onClick={openEditor}
          >
            <Pencil aria-hidden="true" />
            Edit
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            disabled={pending || !canReject}
            onClick={() => setRejecting((open) => !open)}
          >
            <X aria-hidden="true" />
            Reject
          </Button>
          {canRender && (
            <Button size="sm" onClick={() => onRender(candidate.id)}>
              <Play aria-hidden="true" />
              Render clip
            </Button>
          )}
        </div>
      </div>

      {candidate.description !== "" && (
        <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
          {candidate.description}
        </p>
      )}
      <Evidence candidate={candidate} />
      <SourcePreview candidate={candidate} />
      <RenderJobStatus render={render} candidateId={candidate.id} />

      {nudging && (
        <div className="animate-scale-in border-border mt-3 rounded-lg border bg-[oklch(0_0_0/0.18)] p-3">
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-muted-foreground text-[11px] font-medium">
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
            <label className="text-muted-foreground text-[11px] font-medium">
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
          </div>
          <p className="text-muted-foreground mt-2 text-[11px] leading-relaxed">
            Boundaries snap to the nearest stored word. A nudge resets approval,
            because the clip is no longer the one that was approved.
          </p>
        </div>
      )}

      {editing && (
        <div className="animate-scale-in border-border mt-3 rounded-lg border bg-[oklch(0_0_0/0.18)] p-3">
          <div className="space-y-2">
            <label className="text-muted-foreground block text-[11px] font-medium">
              <span className="flex items-center justify-between gap-2">
                Title
                <span className="numeric font-normal">
                  {editTitle.length}/{EDIT_TITLE_MAX}
                </span>
              </span>
              <Input
                className="mt-1 h-8"
                type="text"
                maxLength={EDIT_TITLE_MAX}
                value={editTitle}
                aria-invalid={editTitle.trim() === ""}
                onChange={(event) => setEditTitle(event.target.value)}
              />
            </label>
            <label className="text-muted-foreground block text-[11px] font-medium">
              <span className="flex items-center justify-between gap-2">
                Description (optional)
                <span className="numeric font-normal">
                  {editDescription.length}/{EDIT_DESCRIPTION_MAX}
                </span>
              </span>
              <Textarea
                className="mt-1"
                maxLength={EDIT_DESCRIPTION_MAX}
                value={editDescription}
                onChange={(event) => setEditDescription(event.target.value)}
              />
            </label>
          </div>
          <div className="mt-2 flex items-center gap-2">
            <Button
              size="sm"
              disabled={pending || editTitle.trim() === ""}
              onClick={submitEdit}
            >
              <Check aria-hidden="true" />
              Save
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setEditing(false);
                setEditTitle(candidate.title);
                setEditDescription(candidate.description);
              }}
            >
              Cancel
            </Button>
          </div>
          <p className="text-muted-foreground mt-2 text-[11px] leading-relaxed">
            Editing the text of an approved clip resets it to proposed: the
            approval described the old wording. Re-approve it to render.
          </p>
        </div>
      )}

      {rejecting && (
        <div className="animate-scale-in border-destructive/25 mt-3 rounded-lg border bg-[oklch(0_0_0/0.18)] p-3">
          <label className="text-muted-foreground text-[11px] font-medium">
            Why reject? (optional — kept for future ranking)
            <Input
              className="mt-1 h-8"
              type="text"
              maxLength={280}
              placeholder="e.g. mid-sentence start, no payoff"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <div className="mt-2 flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={pending}
              onClick={() => {
                const trimmed = reason.trim();
                onAction("reject", undefined, trimmed === "" ? undefined : trimmed);
                setRejecting(false);
                setReason("");
              }}
            >
              <X aria-hidden="true" />
              Confirm reject
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setRejecting(false);
                setReason("");
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      {spent && render === null && (
        <p className="text-muted-foreground mt-2 text-[11px]">
          This approval has been consumed. A second render request is refused.
        </p>
      )}
      {failedRender && (
        <p className="text-muted-foreground mt-2 text-[11px]">
          The render failed. Re-approve explicitly before retrying; the failure
          is kept in the record.
        </p>
      )}
    </article>
  );
}

function ChunkRow({
  chunk,
  pending,
  onAction,
  onEdit,
  onRender,
}: {
  chunk: ReviewChunkView;
  pending: boolean;
  onAction: CandidateActionHandler;
  onEdit: CandidateEditHandler;
  onRender: (candidateId: string) => void;
}) {
  return (
    <div className="border-border bg-card/40 overflow-hidden rounded-xl border">
      <div className="border-border/70 bg-surface-2/30 flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground font-mono text-[10px] font-semibold tracking-[0.12em] uppercase">
            Chunk {chunk.index + 1}
          </span>
          <span className="numeric text-muted-foreground text-[11px]">
            {formatClock(chunk.startSec)} – {formatClock(chunk.endSec)}
          </span>
          <ChunkStatusBadge status={chunk.status} />
          <span className="numeric text-muted-foreground text-[11px]">
            attempt {chunk.attempts}/{chunk.maxAttempts}
          </span>
          {chunk.isExhausted && (
            <Badge variant="destructive">Retry exhausted</Badge>
          )}
        </div>
        <span className="text-muted-foreground text-[11px]">
          {chunk.candidates.length} candidate
          {chunk.candidates.length === 1 ? "" : "s"}
        </span>
      </div>

      <div className="space-y-2.5 p-3">
        {(chunk.lastAttemptAt !== null || chunk.completedAt !== null) && (
          <p className="text-muted-foreground numeric text-[11px]">
            {chunk.lastAttemptAt !== null
              ? `Last attempt ${formatUtc(chunk.lastAttemptAt)}`
              : "No attempt recorded"}
            {chunk.completedAt !== null
              ? ` · Completed ${formatUtc(chunk.completedAt)}`
              : ""}
          </p>
        )}
        {chunk.lastError !== null && (
          <div className="border-destructive/25 bg-destructive/8 text-destructive rounded-md border px-2.5 py-1.5 text-[11px]">
            <p>{chunk.lastError}</p>
            {chunk.isExhausted && (
              <p className="mt-1">
                Terminal failure: all automatic retries are used. Use Retry
                failed chunks to reset the attempts and queue it again.
              </p>
            )}
          </div>
        )}

        {chunk.draftError !== null ? (
          <p className="border-warning/25 bg-warning/8 text-warning rounded-md border px-2.5 py-1.5 text-[11px]">
            Drafting failed: {chunk.draftError}
          </p>
        ) : chunk.verifiedAt !== null && chunk.draftedAt === null ? (
          <p className="border-info/25 bg-info/8 text-info rounded-md border px-2.5 py-1.5 text-[11px]">
            Transcript ready — drafting pending. Use Retry drafting above if this
            does not clear on its own.
          </p>
        ) : chunk.draftedAt !== null && chunk.candidates.length === 0 ? (
          <p className="border-border text-muted-foreground rounded-md border px-2.5 py-1.5 text-[11px]">
            Drafted honestly: no self-contained moment in this chunk.
          </p>
        ) : null}

        {chunk.candidates.length === 0 ? (
          <p className="text-muted-foreground px-1 py-2 text-[11px]">
            No candidates from this chunk.
          </p>
        ) : (
          chunk.candidates.map((candidate) => (
            <CandidateCard
              key={candidate.id}
              candidate={candidate}
              pending={pending}
              onAction={(action, bounds, reason) =>
                onAction(candidate.id, action, bounds, reason)
              }
              onEdit={(edit) => onEdit(candidate.id, edit)}
              onRender={onRender}
            />
          ))
        )}
      </div>
    </div>
  );
}

function SectionCard({
  section,
  pending,
  onAction,
  onEdit,
  onRender,
}: {
  section: ReviewSectionView;
  pending: boolean;
  onAction: CandidateActionHandler;
  onEdit: CandidateEditHandler;
  onRender: (candidateId: string) => void;
}) {
  const pct =
    section.chunksTotal > 0
      ? Math.round((section.chunksCompleted / section.chunksTotal) * 100)
      : 0;

  return (
    <Card className="overflow-hidden">
      <CardHeader className="border-border/70 bg-surface-2/20 border-b p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="border-primary/25 bg-primary-soft text-primary flex size-9 shrink-0 items-center justify-center rounded-xl border font-mono text-xs font-semibold">
              S{section.index + 1}
            </span>
            <div>
              <CardTitle>Section {section.index + 1}</CardTitle>
              <CardDescription className="numeric mt-0.5 text-xs">
                {formatClock(section.startSec)} – {formatClock(section.endSec)}
              </CardDescription>
            </div>
          </div>
          <SectionStateBadge state={section.state} />
        </div>

        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto] sm:items-center">
          <div className="bg-surface-3 h-1.5 overflow-hidden rounded-full">
            <div
              className="h-full rounded-full [background-image:var(--gradient-primary)] transition-[width] duration-500 ease-[var(--ease-out-expo)]"
              style={{ width: `${pct}%` }}
            />
          </div>
          <p className="numeric text-muted-foreground text-[11px]">
            {section.chunksCompleted}/{section.chunksTotal} chunks
            {section.chunksFailed > 0
              ? ` · ${section.chunksFailed} failed`
              : ""}{" "}
            · {section.candidatesTotal} candidates · {section.approved} approved
          </p>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 p-3 sm:p-4">
        {section.chunks.length === 0 ? (
          <p className="text-muted-foreground px-1 py-3 text-sm">
            No chunks have been created for this section yet.
          </p>
        ) : (
          section.chunks.map((chunk) => (
            <ChunkRow
              key={chunk.id}
              chunk={chunk}
              pending={pending}
              onAction={onAction}
              onEdit={onEdit}
              onRender={onRender}
            />
          ))
        )}
      </CardContent>
    </Card>
  );
}

type QueueRunSummary =
  | { kind: "idle" }
  | { kind: "paused"; code: "DISK"; message: string }
  | { kind: "rendered"; jobId: string }
  | { kind: "failed"; jobId: string; message: string }
  | { kind: "skipped"; jobId: string };

/**
 * Turn a queue step into one honest sentence. A paused or skipped job is not a
 * success, and a failed clip is not retried automatically.
 */
function describeRun(run: QueueRunSummary): {
  kind: "ok" | "error";
  text: string;
} {
  switch (run.kind) {
    case "rendered":
      return {
        kind: "ok",
        text: "Clip rendered, verified and uploaded to B2.",
      };
    case "failed":
      return {
        kind: "error",
        text: `Render failed: ${run.message}. The clip needs a fresh approval before it can be tried again.`,
      };
    case "paused":
      return {
        kind: "error",
        text: `${run.message} The job stays queued and nothing was claimed.`,
      };
    case "skipped":
      return {
        kind: "error",
        text: "Another process claimed that job first. Refresh to see where it got to.",
      };
    default:
      return { kind: "ok", text: "Nothing is queued." };
  }
}

type PreviewOk = Extract<RetentionPreviewActionResult, { ok: true }>;

const RETENTION_SKIP_LABELS: Record<string, string> = {
  "not-retained-kind": "Clips and transcripts, always kept",
  "outside-namespace": "Keys outside the app's namespace",
  "too-new": "Newer than the retention window",
  "source-unfinished": "Still needed by pending candidates or a live render",
  "source-missing": "Source row missing",
};

/**
 * The retention sweep (T-028).
 *
 * Nothing is deleted until the operator has seen the exact plan and ticked the
 * confirmation. The panel shows what would go, what is kept and why, and the
 * result of the sweep — including per-item failures, which are never hidden.
 */
function RetentionPanel({
  sourceId,
  storage,
}: {
  sourceId: string;
  storage: StorageCheckResult;
}) {
  const router = useRouter();
  const [previewing, startPreview] = useTransition();
  const [deleting, startDelete] = useTransition();
  const [state, setState] = useState<
    | { status: "idle" }
    | { status: "ready"; preview: PreviewOk }
    | { status: "error"; message: string }
  >({ status: "idle" });
  const [confirmed, setConfirmed] = useState(false);
  const [windowDays, setWindowDays] = useState(0);
  const [result, setResult] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  const busy = previewing || deleting;

  const loadPreview = () => {
    setResult(null);
    startPreview(async () => {
      const response = await previewRetention(sourceId, windowDays);
      if (!response.ok) {
        setState({ status: "error", message: response.message });
        return;
      }
      setState({ status: "ready", preview: response });
      setConfirmed(false);
    });
  };

  const remove = () => {
    startDelete(async () => {
      const response = await runRetention({
        sourceId,
        confirm: true,
        maxAgeDays: windowDays,
      });
      if (!response.ok) {
        setResult({ kind: "error", text: response.message });
        return;
      }

      const failed =
        response.failures.length > 0
          ? ` ${response.failures.length} could not be deleted and stayed in the plan.`
          : "";
      const deferred =
        response.deferred > 0
          ? ` ${response.deferred} more await a second sweep.`
          : "";
      setResult({
        kind: response.failures.length > 0 ? "error" : "ok",
        text:
          `Removed ${response.removed} artefact${response.removed === 1 ? "" : "s"} ` +
          `(${formatBytes(response.removedBytes)}).${failed}${deferred}`,
      });
      setConfirmed(false);

      const refreshed = await previewRetention(sourceId, windowDays);
      if (refreshed.ok) {
        setState({ status: "ready", preview: refreshed });
      }
      router.refresh();
    });
  };

  const budgetPct = Math.min(100, Math.round(storage.budget.usedRatio * 100));

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span className="border-border bg-surface-2 text-muted-foreground flex size-9 shrink-0 items-center justify-center rounded-xl border">
              <HardDrive className="size-4" aria-hidden="true" />
            </span>
            <div>
              <CardTitle>Storage and retention</CardTitle>
              <CardDescription>
                Remove only the app&apos;s own intermediates and stored source
                copy. Clips, transcripts and source rows are never touched.
              </CardDescription>
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={loadPreview}
          >
            <RefreshCw aria-hidden="true" />
            {state.status === "idle" ? "Check retention" : "Re-check"}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div
          className={
            storage.budget.level === "full"
              ? "border-destructive/30 bg-destructive/8 rounded-xl border p-3.5 text-sm"
              : storage.budget.level === "warn"
                ? "border-warning/30 bg-warning/8 rounded-xl border p-3.5 text-sm"
                : "border-border bg-surface-2/30 rounded-xl border p-3.5 text-sm"
          }
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-foreground font-medium">B2 storage</p>
            <span className="numeric text-muted-foreground text-[11px]">
              {formatBytes(storage.budget.usedBytes)} /{" "}
              {formatBytes(storage.budget.allowanceBytes)} ({budgetPct}%)
            </span>
          </div>
          <div className="bg-surface-3 mt-2 h-1.5 overflow-hidden rounded-full">
            <div
              className={
                storage.budget.level === "full"
                  ? "bg-destructive h-full rounded-full"
                  : storage.budget.level === "warn"
                    ? "bg-warning h-full rounded-full"
                    : "h-full rounded-full [background-image:var(--gradient-primary)]"
              }
              style={{ width: `${budgetPct}%` }}
            />
          </div>
          <p className="text-muted-foreground mt-2 text-[11px] leading-relaxed">
            {storage.budget.message}
          </p>
          {storage.prunable.sources.length > 0 ? (
            <div className="mt-2.5">
              <p className="text-foreground text-[11px] font-medium">
                Could be pruned
              </p>
              <ul className="text-muted-foreground mt-1 space-y-1 text-[11px]">
                {storage.prunable.sources.slice(0, 3).map((source) => (
                  <li
                    key={source.sourceId}
                    className="flex justify-between gap-3"
                  >
                    <span className="truncate">
                      {source.title ?? source.sourceId}
                    </span>
                    <span className="numeric shrink-0">
                      {formatBytes(source.removableBytes)}
                    </span>
                  </li>
                ))}
              </ul>
              {storage.prunable.sources.length > 3 && (
                <p className="text-muted-foreground mt-1 text-[11px]">
                  …and {storage.prunable.sources.length - 3} more source
                  {storage.prunable.sources.length - 3 === 1 ? "" : "s"}.
                </p>
              )}
            </div>
          ) : (
            <p className="text-muted-foreground mt-2 text-[11px]">
              Nothing is eligible for pruning right now.
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <label
            htmlFor="retention-window"
            className="text-muted-foreground font-medium"
          >
            Only delete artefacts older than
          </label>
          <select
            id="retention-window"
            className="border-input text-foreground hover:border-border-strong focus-visible:border-primary/55 focus-visible:ring-primary/18 h-8 rounded-lg border bg-[oklch(0_0_0/0.16)] px-2.5 text-xs transition-colors focus-visible:ring-[3px] focus-visible:outline-none"
            value={windowDays}
            disabled={busy}
            onChange={(event) => {
              setWindowDays(Number(event.target.value));
              setState({ status: "idle" });
              setConfirmed(false);
              setResult(null);
            }}
          >
            <option value={0}>any age</option>
            <option value={7}>7 days</option>
            <option value={30}>30 days</option>
          </select>
        </div>

        {state.status === "idle" && (
          <p className="text-muted-foreground text-[11px]">
            Checking is read-only. Nothing is deleted until you confirm the
            sweep.
          </p>
        )}

        {state.status === "error" && (
          <p role="alert" className="text-destructive text-sm">
            {state.message}
          </p>
        )}

        {state.status === "ready" && (
          <>
            <div className="grid grid-cols-3 gap-2.5">
              <div className="well rounded-xl p-3">
                <p className="text-muted-foreground text-[10px] tracking-wide uppercase">
                  Stored
                </p>
                <p className="numeric text-foreground mt-1 text-lg font-semibold">
                  {formatBytes(state.preview.plan.storedBytes)}
                </p>
              </div>
              <div className="well rounded-xl p-3">
                <p className="text-muted-foreground text-[10px] tracking-wide uppercase">
                  Removable
                </p>
                <p className="numeric text-foreground mt-1 text-lg font-semibold">
                  {formatBytes(state.preview.plan.removableBytes)}
                </p>
              </div>
              <div className="well rounded-xl p-3">
                <p className="text-muted-foreground text-[10px] tracking-wide uppercase">
                  Artefacts
                </p>
                <p className="numeric text-foreground mt-1 text-lg font-semibold">
                  {state.preview.plan.removable.length}
                </p>
              </div>
            </div>

            {state.preview.explanation !== null && (
              <p className="text-muted-foreground text-sm">
                {state.preview.explanation}
              </p>
            )}

            {state.preview.plan.removable.length > 0 && (
              <div className="space-y-1">
                <p className="text-foreground text-[11px] font-medium">
                  Would delete
                </p>
                <ul className="text-muted-foreground space-y-1 text-[11px]">
                  {state.preview.plan.removable.slice(0, 8).map((artifact) => (
                    <li
                      key={artifact.id}
                      className="flex justify-between gap-3"
                    >
                      <span className="truncate font-mono">
                        {artifact.s3Key}
                      </span>
                      <span className="numeric shrink-0">
                        {formatBytes(artifact.bytes)}
                      </span>
                    </li>
                  ))}
                </ul>
                {state.preview.plan.removable.length > 8 && (
                  <p className="text-muted-foreground text-[11px]">
                    …and {state.preview.plan.removable.length - 8} more.
                  </p>
                )}
              </div>
            )}

            {state.preview.plan.kept.length > 0 && (
              <div className="space-y-1">
                <p className="text-foreground text-[11px] font-medium">Kept</p>
                <ul className="text-muted-foreground space-y-1 text-[11px]">
                  {state.preview.plan.kept.map((entry) => (
                    <li
                      key={entry.reason}
                      className="flex justify-between gap-3"
                    >
                      <span>
                        {RETENTION_SKIP_LABELS[entry.reason] ?? entry.reason} (
                        {entry.count})
                      </span>
                      <span className="numeric shrink-0">
                        {formatBytes(entry.bytes)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {state.preview.plan.removable.length > 0 && (
              <div className="border-border space-y-2.5 border-t pt-3">
                <label className="text-muted-foreground flex items-start gap-2.5 text-[11px] leading-relaxed">
                  <input
                    type="checkbox"
                    className="accent-primary mt-0.5 size-4 shrink-0 cursor-pointer rounded"
                    checked={confirmed}
                    disabled={busy}
                    onChange={(event) => setConfirmed(event.target.checked)}
                  />
                  <span>
                    I understand the selected artefacts are deleted from storage
                    and cannot be recovered. Rendering an affected clip later
                    will need the source to be fetched again.
                  </span>
                </label>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy || !confirmed}
                  onClick={remove}
                >
                  {deleting ? (
                    <Loader2 className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Trash2 aria-hidden="true" />
                  )}
                  Delete {state.preview.plan.removable.length} artefact
                  {state.preview.plan.removable.length === 1 ? "" : "s"}
                </Button>
              </div>
            )}
          </>
        )}

        {result !== null && (
          <p
            role="status"
            aria-live="polite"
            className={
              result.kind === "error"
                ? "text-destructive text-sm"
                : "text-success text-sm"
            }
          >
            {result.text}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The second pass (T-026).
 *
 * Re-scores the proposals already stored for this source against the current
 * brief and clip settings. It reuses the persisted transcripts and evidence, so
 * it makes no ASR call and no model call. Only `PROPOSED` rows are replaced;
 * approvals, rejections and rendered candidates are left exactly as they are.
 */
function SecondPassPanel({
  sourceId,
  status,
}: {
  sourceId: string;
  status: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  const available =
    status === "REVIEW" ||
    status === "DONE" ||
    status === "PAUSED_QUOTA" ||
    status === "PAUSED_APPROVAL";

  const rerank = () => {
    setResult(null);
    startTransition(async () => {
      const response = await rerankFromStoredEvidence(sourceId);
      if (!response.ok) {
        setResult({ kind: "error", text: response.message });
        return;
      }
      setResult({ kind: "ok", text: response.message });
      router.refresh();
    });
  };

  return (
    <Card>
      <CardContent className="p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <span className="border-info/25 bg-info/10 text-info flex size-9 shrink-0 items-center justify-center rounded-xl border">
              <Sparkles className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-foreground flex items-center gap-2 text-sm font-semibold">
                Re-rank stored evidence
              </p>
              <p className="text-muted-foreground mt-1 max-w-2xl text-xs leading-relaxed">
                Re-scores the proposals already found using the persisted
                transcripts and evidence. No audio is transcribed again and no
                model is called. Only proposals awaiting review are replaced;
                approvals, rejections and rendered candidates are kept.
              </p>
              {!available && (
                <p className="text-muted-foreground mt-1.5 text-[11px]">
                  Re-ranking is available once scanning has finished. This
                  source is {status}.
                </p>
              )}
              {result !== null && (
                <p
                  role="status"
                  aria-live="polite"
                  className={
                    result.kind === "error"
                      ? "text-destructive mt-2 text-xs"
                      : "text-success mt-2 text-xs"
                  }
                >
                  {result.text}
                </p>
              )}
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={pending || !available}
            onClick={rerank}
          >
            {pending ? (
              <Loader2 className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw aria-hidden="true" />
            )}
            Re-rank from stored evidence
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function SourceReview({
  view,
  storage,
}: {
  view: ReviewView;
  storage: StorageCheckResult;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  const candidates = view.sections.flatMap((section) =>
    section.chunks.flatMap((chunk) => chunk.candidates),
  );
  const queuedCount = candidates.filter(
    (candidate) =>
      candidate.render?.status === "QUEUED" ||
      candidate.render?.status === "RENDERING",
  ).length;
  const renderedCount = candidates.filter(
    (candidate) => candidate.render?.status === "DONE",
  ).length;

  // Verified chunks that still owe a first-pass draft. A source cannot finalize
  // while any exist, and a failed draft leaves one behind with a reason.
  const pendingDraftChunks = view.sections
    .flatMap((section) => section.chunks)
    .filter((chunk) => chunk.verifiedAt !== null && chunk.draftedAt === null);
  const failedDrafts = pendingDraftChunks.filter(
    (chunk) => chunk.draftError !== null,
  ).length;

  const failedChunks = view.sections
    .flatMap((section) => section.chunks)
    .filter((chunk) => chunk.status === "FAILED");

  const onAction: CandidateActionHandler = (
    candidateId,
    action,
    bounds,
    reason,
  ) => {
    startTransition(async () => {
      const result = await reviewCandidate({
        candidateId,
        action,
        ...(bounds ?? {}),
        ...(reason === undefined ? {} : { reason }),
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
            ? "Approved. Use Render clip to render it locally."
            : action === "nudge"
              ? "Boundaries snapped and saved. Approval was reset."
              : "Rejected.",
      });
      router.refresh();
    });
  };

  const onEdit: CandidateEditHandler = (candidateId, edit) => {
    // Read before the request: after it, the refreshed data no longer says what
    // the status was when the operator pressed Save.
    const wasApproved =
      candidates.find((candidate) => candidate.id === candidateId)?.status ===
      "APPROVED";
    return new Promise<boolean>((resolve) => {
      startTransition(async () => {
        const result = await editCandidate({ candidateId, ...edit });
        if (!result.ok) {
          setMessage({ kind: "error", text: result.message });
          resolve(false);
          return;
        }
        setMessage({
          kind: "ok",
          text: result.noop
            ? "No change."
            : wasApproved
              ? "Saved. The previous approval was reset — re-approve the clip to render it."
              : "Saved.",
        });
        router.refresh();
        resolve(true);
      });
    });
  };

  const onRender = (candidateId: string) => {
    startTransition(async () => {
      const result = await enqueueRender(candidateId);
      if (!result.ok) {
        setMessage({ kind: "error", text: result.message });
        return;
      }
      setMessage(describeRun(result.run));
      router.refresh();
    });
  };

  const onRunQueue = () => {
    startTransition(async () => {
      const result = await runRenderQueue(1);
      if (!result.ok) {
        setMessage({ kind: "error", text: result.message });
        return;
      }
      const first = result.results[0];
      setMessage(
        first === undefined
          ? { kind: "ok", text: "Nothing is queued." }
          : describeRun(first),
      );
      router.refresh();
    });
  };

  const onStartScan = () => {
    startTransition(async () => {
      const result = await startSourceScan(view.source.id);
      if (!result.ok) {
        setMessage({ kind: "error", text: result.message });
        return;
      }
      setMessage({ kind: "ok", text: result.message });
      router.refresh();
    });
  };

  const onRetryDraft = () => {
    startTransition(async () => {
      const result = await retrySourceDrafting(view.source.id);
      if (!result.ok) {
        setMessage({ kind: "error", text: result.message });
        return;
      }
      setMessage({ kind: "ok", text: result.message });
      router.refresh();
    });
  };

  const onRetryChunks = () => {
    startTransition(async () => {
      const result = await retryFailedChunks(view.source.id);
      if (!result.ok) {
        setMessage({ kind: "error", text: result.message });
        return;
      }
      setMessage({ kind: "ok", text: result.message });
      router.refresh();
    });
  };

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <header className="animate-fade-up">
        <Link
          href="/dashboard"
          className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs font-medium transition-colors"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          Back to sources
        </Link>

        <div className="mt-4 flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{view.source.kind}</Badge>
              <SourceStatusBadge status={view.source.status} />
            </div>
            <h1 className="text-foreground mt-2.5 text-3xl font-semibold tracking-[-0.035em] text-balance sm:text-4xl">
              {view.source.title ?? "Untitled source"}
            </h1>
            <p className="text-muted-foreground mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
              <span className="numeric inline-flex items-center gap-1">
                <Clock className="size-3.5" aria-hidden="true" />
                {formatClock(view.source.durationSec)}
              </span>
              <span aria-hidden="true" className="text-border-strong">
                ·
              </span>
              <span>Target {view.source.targetClips} clips</span>
              <span aria-hidden="true" className="text-border-strong">
                ·
              </span>
              <span className="numeric">
                {view.source.minClipSec}–{view.source.maxClipSec}s
              </span>
            </p>
            {view.source.brief !== null && view.source.brief.trim() !== "" && (
              <p className="text-muted-foreground mt-2 max-w-2xl text-sm leading-relaxed">
                <span className="text-foreground font-medium">Brief:</span>{" "}
                {view.source.brief}
              </p>
            )}
          </div>
          {(view.source.status === "READY" ||
            view.source.status === "FAILED") && (
            <Button
              size="sm"
              variant="default"
              disabled={pending}
              onClick={onStartScan}
            >
              {pending ? (
                <Loader2 className="animate-spin" aria-hidden="true" />
              ) : (
                <Sparkles aria-hidden="true" />
              )}
              {view.source.status === "FAILED"
                ? "Restart analysis"
                : "Start analysis"}
            </Button>
          )}
        </div>
      </header>

      {view.source.kind !== "UPLOAD" && (
        <div className="animate-fade-up border-warning/30 bg-warning/8 flex gap-3 rounded-xl border p-4">
          <AlertTriangle
            className="text-warning mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <div>
            <p className="text-foreground text-sm font-medium">
              URL source: the video is not stored here
            </p>
            <p className="text-muted-foreground mt-1 text-sm leading-relaxed">
              This {view.source.kind} source is re-fetched when a clip renders.
              If the upstream video is deleted or made private, any
              approved-but-unrendered candidate becomes unrecoverable. Render
              what you want to keep before removing the upstream video.
            </p>
          </div>
        </div>
      )}

      {view.paused !== null && (
        <div className="animate-fade-up border-destructive/30 bg-destructive/8 flex gap-3 rounded-xl border p-4">
          <PauseCircle
            className="text-destructive mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <div>
            <p className="text-foreground text-sm font-medium">
              {view.paused.title}
            </p>
            <p className="text-muted-foreground mt-1 text-sm leading-relaxed">
              {view.paused.detail}
            </p>
          </div>
        </div>
      )}

      {pendingDraftChunks.length > 0 && (
        <div className="animate-fade-up border-warning/30 bg-warning/8 flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
          <div className="flex min-w-0 items-start gap-3">
            <Scissors className="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div>
              <p className="text-foreground text-sm font-medium">
                {pendingDraftChunks.length} verified chunk
                {pendingDraftChunks.length === 1 ? "" : "s"} still owe
                drafting
                {failedDrafts > 0
                  ? ` (${failedDrafts} failed)`
                  : ""}
              </p>
              <p className="text-muted-foreground mt-1 max-w-2xl text-sm leading-relaxed">
                This source cannot be trimmed or finalized until every verified
                chunk has finished drafting. Your scan is kept; re-request just
                the drafting pass, which makes no GPU and no new ASR call.
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={onRetryDraft}
          >
            {pending ? (
              <Loader2 className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw aria-hidden="true" />
            )}
            Retry drafting
          </Button>
        </div>
      )}

      {failedChunks.length > 0 && (
        <div className="animate-fade-up border-destructive/30 bg-destructive/8 flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
          <div className="flex min-w-0 items-start gap-3">
            <AlertTriangle
              className="text-destructive mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
            <div>
              <p className="text-foreground text-sm font-medium">
                {failedChunks.length} chunk
                {failedChunks.length === 1 ? "" : "s"} failed to scan
              </p>
              <p className="text-muted-foreground mt-1 max-w-2xl text-sm leading-relaxed">
                A failed chunk stops the source from advancing and cannot
                finalize. Retrying resets only the attempt budget of the failed
                chunks and re-queues them; completed chunks and their costs are
                kept.
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={onRetryChunks}
          >
            {pending ? (
              <Loader2 className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw aria-hidden="true" />
            )}
            Retry failed chunks
          </Button>
        </div>
      )}

      {message !== null && (
        <div
          role="status"
          aria-live="polite"
          className={
            message.kind === "error"
              ? "animate-scale-in border-destructive/30 bg-destructive/8 text-foreground flex items-start gap-2.5 rounded-xl border p-3.5 text-sm"
              : "animate-scale-in border-success/30 bg-success/8 text-foreground flex items-start gap-2.5 rounded-xl border p-3.5 text-sm"
          }
        >
          {message.kind === "error" ? (
            <AlertTriangle
              className="text-destructive mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
          ) : (
            <CheckCircle2
              className="text-success mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
          )}
          <span>{message.text}</span>
        </div>
      )}

      <section
        aria-label="Review totals"
        className="animate-fade-up grid grid-cols-2 gap-3 lg:grid-cols-4"
      >
        <Metric
          icon={ListChecks}
          label="Chunks complete"
          value={`${view.totals.chunksCompleted} / ${view.totals.chunksTotal}`}
          hint={
            view.totals.chunksFailed > 0
              ? `${view.totals.chunksFailed} failed`
              : "Every chunk accounted for"
          }
          tone="primary"
        />
        <Metric
          icon={Layers}
          label="Candidates"
          value={String(view.totals.candidatesTotal)}
          hint="Ranked across all chunks"
          tone="info"
        />
        <Metric
          icon={CheckCircle2}
          label="Approved"
          value={String(view.totals.approved)}
          hint="Cleared for rendering"
          tone="warning"
        />
        <Metric
          icon={Film}
          label="Rendered"
          value={String(renderedCount)}
          hint="Uploaded to your storage"
          tone="success"
        />
      </section>

      <section className="animate-fade-up border-primary/20 relative overflow-hidden rounded-2xl border bg-[linear-gradient(135deg,oklch(0.8_0.135_78/0.1),oklch(0.185_0.006_70/0.35))] p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <span className="border-primary/25 bg-primary-soft text-primary flex size-10 shrink-0 items-center justify-center rounded-xl border shadow-[0_0_26px_-12px_oklch(0.8_0.135_78/0.9)]">
              <Play className="size-4" aria-hidden="true" />
            </span>
            <div>
              <p className="text-foreground text-sm font-semibold">
                Local render queue
              </p>
              <p className="text-muted-foreground mt-0.5 max-w-xl text-xs leading-relaxed">
                {queuedCount === 0
                  ? "Nothing is waiting. Rendering runs one clip at a time on this machine."
                  : `${queuedCount} clip${queuedCount === 1 ? "" : "s"} waiting. Rendering runs one clip at a time on this machine.`}
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={pending || queuedCount === 0}
            onClick={onRunQueue}
          >
            <RefreshCw aria-hidden="true" />
            Run queue
          </Button>
        </div>
      </section>

      <div className="border-border bg-surface-2/25 text-muted-foreground flex items-start gap-2.5 rounded-xl border p-3.5 text-xs leading-relaxed">
        <ShieldCheck
          className="text-primary/80 mt-0.5 size-4 shrink-0"
          aria-hidden="true"
        />
        <p>
          Approval is required before rendering. A render request for anything
          not approved is refused on the server, and an approval can be consumed
          only once. A preflight refusal — missing font, missing tool, short
          disk or a URL source — leaves the approval untouched.
        </p>
      </div>

      <SecondPassPanel sourceId={view.source.id} status={view.source.status} />

      <RetentionPanel sourceId={view.source.id} storage={storage} />

      {view.sections.length === 0 ? (
        <EmptyState
          icon={<Layers className="size-5" aria-hidden="true" />}
          title="No sections yet"
          description="Sections appear when the source is laid out for scanning. Nothing is fabricated while it is pending."
        />
      ) : (
        <div className="space-y-4">
          {view.sections.map((section) => (
            <SectionCard
              key={section.id}
              section={section}
              pending={pending}
              onAction={onAction}
              onEdit={onEdit}
              onRender={onRender}
            />
          ))}
        </div>
      )}

      {pending && (
        <div
          role="status"
          aria-live="polite"
          className="border-border bg-popover/95 text-foreground fixed bottom-6 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border px-4 py-2 text-xs shadow-[var(--shadow-lg)] backdrop-blur"
        >
          <Loader2
            className="text-primary size-3.5 animate-spin"
            aria-hidden="true"
          />
          Working… a local render can take a minute or two.
        </div>
      )}
    </div>
  );
}
