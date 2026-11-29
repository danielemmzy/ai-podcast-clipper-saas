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
  Clock,
  HardDrive,
  Loader2,
  PauseCircle,
  Play,
  RefreshCw,
  Scissors,
  Trash2,
  X,
} from "lucide-react";

import {
  previewRetention,
  runRetention,
  type RetentionPreviewActionResult,
} from "~/actions/retention";
import { enqueueRender, runRenderQueue } from "~/actions/render";
import { reviewCandidate } from "~/actions/review";
import { rerankFromStoredEvidence } from "~/actions/second-pass";
import { formatBytes } from "~/lib/pipeline/disk";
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

function CandidateStatusBadge({
  status,
  render,
}: {
  status: string;
  render: ReviewRenderJobView | null;
}) {
  switch (status) {
    case "APPROVED":
      return <Badge variant="secondary">Approved</Badge>;
    case "REJECTED":
      return <Badge variant="destructive">Rejected</Badge>;
    case "RENDERED":
      // The candidate status means "approval consumed"; the job says what
      // actually happened, so a queued clip is never shown as rendered.
      if (render?.status === "DONE") return <Badge>Rendered</Badge>;
      if (render?.status === "RENDERING")
        return <Badge variant="secondary">Rendering</Badge>;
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

/**
 * What the newest render job says, verbatim.
 *
 * The candidate status means "approval consumed"; only the job knows whether
 * the clip is queued, rendering, uploaded or failed. A queued clip is never
 * shown as rendered.
 */
function RenderJobStatus({ render }: { render: ReviewRenderJobView | null }) {
  if (render === null) return null;

  if (render.status === "DONE") {
    return (
      <div className="mt-2 rounded-md border border-emerald-600/30 bg-emerald-50 p-2 text-xs text-emerald-900">
        <p className="inline-flex items-center gap-1 font-medium">
          <Check className="h-3 w-3" />
          Rendered and uploaded
        </p>
        {render.outputKey !== null && (
          <p className="mt-1 font-mono break-all">{render.outputKey}</p>
        )}
        {render.completedAt !== null && (
          <p className="mt-1">
            Finished {render.completedAt.slice(0, 16).replace("T", " ")} UTC
          </p>
        )}
      </div>
    );
  }

  if (render.status === "FAILED") {
    return (
      <div className="border-destructive/40 bg-destructive/5 mt-2 rounded-md border p-2 text-xs">
        <p className="text-destructive inline-flex items-center gap-1 font-medium">
          <AlertTriangle className="h-3 w-3" />
          Render failed
          {render.attempts > 0
            ? ` after ${render.attempts} attempt${render.attempts === 1 ? "" : "s"}`
            : ""}
        </p>
        {render.error !== null && (
          <p className="mt-1 break-words">{render.error}</p>
        )}
        <p className="text-muted-foreground mt-1">
          The queue does not retry a failed clip. Re-approve it to queue a fresh
          render.
        </p>
      </div>
    );
  }

  return (
    <div className="mt-2 flex items-start gap-2 rounded-md border p-2 text-xs">
      <Loader2 className="mt-0.5 h-3 w-3 shrink-0 animate-spin" />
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
  onRender,
}: {
  candidate: ReviewCandidateView;
  pending: boolean;
  onAction: (
    action: "approve" | "nudge" | "reject",
    bounds?: { startSec: number; endSec: number },
  ) => void;
  onRender: (candidateId: string) => void;
}) {
  const [nudging, setNudging] = useState(false);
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
  const canRender = candidate.status === "APPROVED" && !pending;
  const render = candidate.render;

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
            <CandidateStatusBadge status={candidate.status} render={render} />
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
            {failedRender ? "Re-approve" : "Approve"}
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
          {canRender && (
            <Button size="sm" onClick={() => onRender(candidate.id)}>
              <Play className="mr-1 h-3 w-3" />
              Render clip
            </Button>
          )}
        </div>
      </div>

      {candidate.description !== "" && (
        <p className="text-muted-foreground mt-2 text-sm">
          {candidate.description}
        </p>
      )}
      <Evidence candidate={candidate} />
      <RenderJobStatus render={render} />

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

      {spent && render === null && (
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
  onRender,
}: {
  chunk: ReviewChunkView;
  pending: boolean;
  onAction: (
    candidateId: string,
    action: "approve" | "nudge" | "reject",
    bounds?: { startSec: number; endSec: number },
  ) => void;
  onRender: (candidateId: string) => void;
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
              onRender={onRender}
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
  onRender,
}: {
  section: ReviewSectionView;
  pending: boolean;
  onAction: (
    candidateId: string,
    action: "approve" | "nudge" | "reject",
    bounds?: { startSec: number; endSec: number },
  ) => void;
  onRender: (candidateId: string) => void;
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

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <HardDrive className="h-4 w-4" />
              Storage and retention
            </CardTitle>
            <CardDescription>
              Remove only the app&apos;s own intermediates and stored source
              copy. Clips, transcripts and source rows are never touched.
            </CardDescription>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={loadPreview}
          >
            <RefreshCw className="mr-1 h-3 w-3" />
            {state.status === "idle" ? "Check retention" : "Re-check"}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div
          className={
            storage.budget.level === "full"
              ? "border-destructive/40 bg-destructive/5 rounded-md border p-3 text-sm"
              : storage.budget.level === "warn"
                ? "rounded-md border border-amber-500/40 bg-amber-50 p-3 text-sm text-amber-900"
                : "rounded-md border p-3 text-sm"
          }
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-medium">B2 storage</p>
            <span className="text-xs">
              {formatBytes(storage.budget.usedBytes)} /{" "}
              {formatBytes(storage.budget.allowanceBytes)} (
              {Math.round(storage.budget.usedRatio * 100)}%)
            </span>
          </div>
          <p className="text-muted-foreground mt-1 text-xs">
            {storage.budget.message}
          </p>
          {storage.prunable.sources.length > 0 ? (
            <div className="mt-2">
              <p className="text-xs font-medium">Could be pruned</p>
              <ul className="text-muted-foreground mt-1 space-y-1 text-xs">
                {storage.prunable.sources.slice(0, 3).map((source) => (
                  <li
                    key={source.sourceId}
                    className="flex justify-between gap-3"
                  >
                    <span className="truncate">
                      {source.title ?? source.sourceId}
                    </span>
                    <span className="shrink-0">
                      {formatBytes(source.removableBytes)}
                    </span>
                  </li>
                ))}
              </ul>
              {storage.prunable.sources.length > 3 && (
                <p className="text-muted-foreground mt-1 text-xs">
                  …and {storage.prunable.sources.length - 3} more source
                  {storage.prunable.sources.length - 3 === 1 ? "" : "s"}.
                </p>
              )}
            </div>
          ) : (
            <p className="text-muted-foreground mt-2 text-xs">
              Nothing is eligible for pruning right now.
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <label htmlFor="retention-window" className="font-medium">
            Only delete artefacts older than
          </label>
          <select
            id="retention-window"
            className="bg-background rounded-md border px-2 py-1"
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
          <p className="text-muted-foreground text-xs">
            Checking is read-only. Nothing is deleted until you confirm the
            sweep.
          </p>
        )}

        {state.status === "error" && (
          <p className="text-destructive text-sm">{state.message}</p>
        )}

        {state.status === "ready" && (
          <>
            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-md border p-3">
                <p className="text-muted-foreground text-xs">Stored</p>
                <p className="text-lg font-semibold">
                  {formatBytes(state.preview.plan.storedBytes)}
                </p>
              </div>
              <div className="rounded-md border p-3">
                <p className="text-muted-foreground text-xs">Removable</p>
                <p className="text-lg font-semibold">
                  {formatBytes(state.preview.plan.removableBytes)}
                </p>
              </div>
              <div className="rounded-md border p-3">
                <p className="text-muted-foreground text-xs">Artefacts</p>
                <p className="text-lg font-semibold">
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
                <p className="text-xs font-medium">Would delete</p>
                <ul className="text-muted-foreground space-y-1 text-xs">
                  {state.preview.plan.removable.slice(0, 8).map((artifact) => (
                    <li
                      key={artifact.id}
                      className="flex justify-between gap-3"
                    >
                      <span className="truncate font-mono">
                        {artifact.s3Key}
                      </span>
                      <span className="shrink-0">
                        {formatBytes(artifact.bytes)}
                      </span>
                    </li>
                  ))}
                </ul>
                {state.preview.plan.removable.length > 8 && (
                  <p className="text-muted-foreground text-xs">
                    …and {state.preview.plan.removable.length - 8} more.
                  </p>
                )}
              </div>
            )}

            {state.preview.plan.kept.length > 0 && (
              <div className="space-y-1">
                <p className="text-xs font-medium">Kept</p>
                <ul className="text-muted-foreground space-y-1 text-xs">
                  {state.preview.plan.kept.map((entry) => (
                    <li
                      key={entry.reason}
                      className="flex justify-between gap-3"
                    >
                      <span>
                        {RETENTION_SKIP_LABELS[entry.reason] ?? entry.reason} (
                        {entry.count})
                      </span>
                      <span className="shrink-0">
                        {formatBytes(entry.bytes)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {state.preview.plan.removable.length > 0 && (
              <div className="space-y-2 border-t pt-3">
                <label className="flex items-start gap-2 text-xs">
                  <input
                    type="checkbox"
                    className="mt-0.5"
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
                    <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                  ) : (
                    <Trash2 className="mr-1 h-3 w-3" />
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
            className={
              result.kind === "error"
                ? "text-destructive text-sm"
                : "text-sm text-emerald-700"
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
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <RefreshCw className="h-4 w-4" />
          Re-rank stored evidence
        </CardTitle>
        <CardDescription>
          Re-scores the proposals already found using the persisted transcripts
          and evidence. No audio is transcribed again and no model is called.
          Only proposals awaiting review are replaced; approvals, rejections and
          rendered candidates are kept.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!available && (
          <p className="text-muted-foreground text-xs">
            Re-ranking is available once scanning has finished. This source is{" "}
            {status}.
          </p>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={pending || !available}
          onClick={rerank}
        >
          {pending ? (
            <Loader2 className="mr-1 h-3 w-3 animate-spin" />
          ) : (
            <RefreshCw className="mr-1 h-3 w-3" />
          )}
          Re-rank from stored evidence
        </Button>
        {result !== null && (
          <p
            className={
              result.kind === "error"
                ? "text-destructive text-sm"
                : "text-sm text-emerald-700"
            }
          >
            {result.text}
          </p>
        )}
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
            ? "Approved. Use Render clip to render it locally."
            : action === "nudge"
              ? "Boundaries snapped and saved. Approval was reset."
              : "Rejected.",
      });
      router.refresh();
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

      {view.source.kind !== "UPLOAD" && (
        <div className="flex gap-3 rounded-md border border-amber-500/40 bg-amber-50 p-4 text-amber-900">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
          <div>
            <p className="text-sm font-medium">
              URL source: the video is not stored here
            </p>
            <p className="mt-1 text-sm">
              This {view.source.kind} source is re-fetched when a clip renders.
              If the upstream video is deleted or made private, any
              approved-but-unrendered candidate becomes unrecoverable. Render
              what you want to keep before removing the upstream video.
            </p>
          </div>
        </div>
      )}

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

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3">
        <div>
          <p className="text-sm font-medium">Local render queue</p>
          <p className="text-muted-foreground mt-1 text-xs">
            {queuedCount === 0
              ? "Nothing is waiting. Rendering runs one clip at a time on this machine."
              : `${queuedCount} clip${queuedCount === 1 ? "" : "s"} waiting. Rendering runs one clip at a time on this machine.`}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={pending || queuedCount === 0}
          onClick={onRunQueue}
        >
          <RefreshCw className="mr-1 h-3 w-3" />
          Run queue
        </Button>
      </div>

      <p className="text-muted-foreground text-xs">
        Approval is required before rendering. A render request for anything not
        approved is refused on the server, and an approval can be consumed only
        once. A preflight refusal — missing font, missing tool, short disk or a
        URL source — leaves the approval untouched.
      </p>

      <SecondPassPanel sourceId={view.source.id} status={view.source.status} />

      <RetentionPanel sourceId={view.source.id} storage={storage} />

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
              onRender={onRender}
            />
          ))}
        </div>
      )}

      {pending && (
        <p className="text-muted-foreground inline-flex items-center gap-2 text-xs">
          <Loader2 className="h-3 w-3 animate-spin" />
          Working… a local render can take a minute or two.
        </p>
      )}
    </div>
  );
}
