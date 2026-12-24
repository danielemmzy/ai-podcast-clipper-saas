"use client";

import type { Clip } from "@prisma/client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  ArrowUpRight,
  ChevronRight,
  Film,
  FileVideo,
  Layers,
  ListChecks,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Twitch,
  Upload,
  Youtube,
} from "lucide-react";

import { ClipDisplay } from "./clip-display";
import { FinishedClips } from "./finished-clips";
import { SourceIntake } from "./source-intake";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

import { formatUtcDate } from "~/lib/utils";
import type { FinishedClipRow } from "~/server/clips-service";

interface SourceRow {
  id: string;
  kind: string;
  status: string;
  title: string | null;
  durationSec: number | null;
  createdAt: Date;
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return "—";
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

const KIND_META: Record<
  string,
  { label: string; icon: typeof FileVideo; tone: string }
> = {
  UPLOAD: {
    label: "Upload",
    icon: FileVideo,
    tone: "text-info",
  },
  YOUTUBE: {
    label: "YouTube",
    icon: Youtube,
    tone: "text-destructive",
  },
  TWITCH: {
    label: "Twitch",
    icon: Twitch,
    tone: "text-[oklch(0.72_0.16_300)]",
  },
};

function StatusDot({ tone }: { tone: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block size-1.5 shrink-0 rounded-full ${tone}`}
    />
  );
}

function SourceStatusBadge({ status }: { status: string }) {
  switch (status) {
    case "READY":
      return <Badge variant="info">Ready</Badge>;
    case "FAILED":
      return <Badge variant="destructive">Failed</Badge>;
    case "PAUSED_QUOTA":
      return <Badge variant="destructive">Paused · quota</Badge>;
    case "PAUSED_APPROVAL":
      return <Badge variant="warning">Awaiting approval</Badge>;
    case "SCANNING":
      return (
        <Badge variant="info">
          <StatusDot tone="bg-info animate-pulse-soft" />
          Scanning
        </Badge>
      );
    case "REVIEW":
      return (
        <Badge variant="warning">
          <StatusDot tone="bg-warning" />
          In review
        </Badge>
      );
    case "RENDERING":
      return (
        <Badge variant="info">
          <StatusDot tone="bg-info animate-pulse-soft" />
          Rendering
        </Badge>
      );
    case "DONE":
      return (
        <Badge variant="success">
          <StatusDot tone="bg-success" />
          Done
        </Badge>
      );
    case "PROBING":
      return <Badge variant="outline">Probing</Badge>;
    default:
      return <Badge variant="outline">Created</Badge>;
  }
}

function StatCard({
  icon: Icon,
  label,
  value,
  hint,
  accent,
}: {
  icon: typeof Film;
  label: string;
  value: number;
  hint: string;
  accent: "primary" | "info" | "success";
}) {
  const accentClass = {
    primary: "text-primary bg-primary-soft border-primary/20",
    info: "text-info bg-info/10 border-info/20",
    success: "text-success bg-success/10 border-success/20",
  }[accent];

  return (
    <div className="panel group relative overflow-hidden rounded-2xl p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-muted-foreground text-[11px] font-medium tracking-[0.14em] uppercase">
            {label}
          </p>
          <p className="numeric text-foreground mt-2 text-3xl font-semibold tracking-tight">
            {value}
          </p>
        </div>
        <span
          className={`flex size-9 items-center justify-center rounded-xl border ${accentClass}`}
        >
          <Icon className="size-4" aria-hidden="true" />
        </span>
      </div>
      <p className="text-muted-foreground mt-1 text-xs">{hint}</p>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-4 -bottom-px h-px bg-[linear-gradient(90deg,transparent,oklch(1_0_0/0.12),transparent)]"
      />
    </div>
  );
}

export function DashboardClient({
  uploadedFiles,
  sources,
  clips,
  finishedClips,
  billingActive,
}: {
  uploadedFiles: {
    id: string;
    s3Key: string;
    filename: string;
    status: string;
    clipsCount: number;
    createdAt: Date;
  }[];
  sources: SourceRow[];
  clips: Clip[];
  finishedClips: FinishedClipRow[];
  billingActive: boolean;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const router = useRouter();

  const inReview = sources.filter(
    (source) => source.status === "REVIEW",
  ).length;

  const handleRefresh = async () => {
    setRefreshing(true);
    router.refresh();
    setTimeout(() => setRefreshing(false), 600);
  };

  return (
    <div className="flex flex-col gap-8">
      <section className="animate-fade-up">
        <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
          <div className="max-w-2xl">
            <span className="border-border bg-surface-2/60 text-muted-foreground inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[11px] font-medium tracking-[0.12em] uppercase">
              <Sparkles className="text-primary size-3" aria-hidden="true" />
              Long-form in. Short-form out.
            </span>
            <h1 className="text-foreground mt-4 text-4xl font-semibold tracking-[-0.035em] text-balance sm:text-5xl">
              Turn long recordings into{" "}
              <span className="text-gradient">clips worth posting</span>.
            </h1>
            <p className="text-muted-foreground mt-3 max-w-xl text-sm leading-relaxed text-pretty sm:text-base">
              Upload once, scan for the strongest moments, and approve every cut
              before anything renders. Clips come out vertical, captioned and
              ready to download.
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {billingActive && (
              <Button variant="outline" asChild>
                <Link href="/dashboard/billing">Buy credits</Link>
              </Button>
            )}
            <Button asChild>
              <a href="#add-source">
                <Plus aria-hidden="true" />
                Add a source
              </a>
            </Button>
          </div>
        </div>

        <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatCard
            icon={Layers}
            label="Sources"
            value={sources.length}
            hint="Recordings in your studio"
            accent="primary"
          />
          <StatCard
            icon={ListChecks}
            label="In review"
            value={inReview}
            hint="Waiting on your decision"
            accent="info"
          />
          <StatCard
            icon={Film}
            label="Clips"
            value={clips.length + finishedClips.length}
            hint="Rendered and ready to download"
            accent="success"
          />
        </div>
      </section>

      <Tabs
        defaultValue="sources"
        className="animate-fade-up [animation-delay:80ms]"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList>
            <TabsTrigger value="sources">
              Sources
              <span className="numeric bg-surface-3 text-muted-foreground rounded-full px-1.5 py-0.5 text-[10px]">
                {sources.length}
              </span>
            </TabsTrigger>
            <TabsTrigger value="clips">
              Clips
              <span className="numeric bg-surface-3 text-muted-foreground rounded-full px-1.5 py-0.5 text-[10px]">
                {clips.length + finishedClips.length}
              </span>
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="sources" aria-label="Sources">
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)] xl:items-start">
            <Card id="add-source" className="scroll-mt-24">
              <CardHeader>
                <div className="flex items-center gap-2">
                  <span className="border-primary/25 bg-primary-soft text-primary flex size-8 items-center justify-center rounded-lg border">
                    <Upload className="size-4" aria-hidden="true" />
                  </span>
                  <CardTitle>Add a source</CardTitle>
                </div>
                <CardDescription>
                  Upload a recording you have the rights to. Storage verifies
                  the object before the source is marked ready.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <SourceIntake />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <CardTitle>Your sources</CardTitle>
                    <CardDescription>
                      Open a source to review ranked candidates and render the
                      ones you approve.
                    </CardDescription>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleRefresh}
                    disabled={refreshing}
                  >
                    {refreshing ? (
                      <Loader2 className="animate-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw aria-hidden="true" />
                    )}
                    Refresh
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                {sources.length === 0 ? (
                  <EmptyState
                    icon={<Layers className="size-5" aria-hidden="true" />}
                    title="No sources yet"
                    description="Your first upload will appear here with its scan status and a link into review."
                    action={
                      <Button variant="outline" size="sm" asChild>
                        <a href="#add-source">
                          <Upload aria-hidden="true" />
                          Upload a recording
                        </a>
                      </Button>
                    }
                  />
                ) : (
                  <ul className="divide-border border-border divide-y overflow-hidden rounded-xl border">
                    {sources.map((source) => {
                      const meta = KIND_META[source.kind] ?? {
                        label: source.kind,
                        icon: FileVideo,
                        tone: "text-muted-foreground",
                      };
                      const Icon = meta.icon;
                      return (
                        <li key={source.id}>
                          <Link
                            href={`/dashboard/sources/${source.id}`}
                            className="group bg-surface-2/20 hover:bg-surface-2/60 flex items-center gap-3 px-3 py-3 transition-colors duration-200 sm:px-4"
                          >
                            <span
                              className={`border-border bg-surface-2 flex size-9 shrink-0 items-center justify-center rounded-lg border ${meta.tone}`}
                            >
                              <Icon className="size-4" aria-hidden="true" />
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="text-foreground truncate text-sm font-medium">
                                {source.title ?? source.id}
                              </p>
                              <p className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                                <span>{meta.label}</span>
                                <span
                                  aria-hidden="true"
                                  className="text-border-strong"
                                >
                                  ·
                                </span>
                                <span className="numeric">
                                  {formatDuration(source.durationSec)}
                                </span>
                                <span
                                  aria-hidden="true"
                                  className="text-border-strong"
                                >
                                  ·
                                </span>
                                <span>
                                  {formatUtcDate(source.createdAt)}
                                </span>
                              </p>
                            </div>
                            <SourceStatusBadge status={source.status} />
                            <ChevronRight
                              aria-hidden="true"
                              className="text-muted-foreground group-hover:text-foreground size-4 shrink-0 transition-transform duration-200 group-hover:translate-x-0.5"
                            />
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </CardContent>
            </Card>
          </div>

          {uploadedFiles.length > 0 && (
            <details className="group border-border bg-surface-2/20 mt-6 overflow-hidden rounded-2xl border">
              <summary className="hover:bg-surface-2/40 flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-4 transition-colors sm:px-6 [&::-webkit-details-marker]:hidden">
                <div>
                  <p className="text-foreground flex items-center gap-2 text-sm font-medium">
                    Legacy uploads
                    <span className="numeric bg-surface-3 text-muted-foreground rounded-full px-1.5 py-0.5 text-[10px]">
                      {uploadedFiles.length}
                    </span>
                  </p>
                  <p className="text-muted-foreground mt-0.5 text-xs">
                    Files processed by the previous pipeline.
                  </p>
                </div>
                <ChevronRight
                  aria-hidden="true"
                  className="text-muted-foreground size-4 shrink-0 transition-transform duration-200 group-open:rotate-90"
                />
              </summary>
              <div className="border-border border-t">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>File</TableHead>
                      <TableHead>Uploaded</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Clips</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {uploadedFiles.map((item) => (
                      <TableRow key={item.id}>
                        <TableCell className="max-w-xs truncate font-medium">
                          {item.filename}
                        </TableCell>
                        <TableCell className="text-muted-foreground text-sm">
                          {formatUtcDate(item.createdAt)}
                        </TableCell>
                        <TableCell>
                          {item.status === "no credits" ||
                          item.status === "failed" ? (
                            <Badge variant="destructive">
                              {item.status === "no credits"
                                ? "No credits"
                                : "Failed"}
                            </Badge>
                          ) : (
                            <Badge variant="outline">
                              {item.status === "processed"
                                ? "Processed"
                                : item.status === "processing"
                                  ? "Processing"
                                  : "Queued"}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-sm">
                          {item.clipsCount > 0 ? (
                            <span className="numeric">
                              {item.clipsCount} clip
                              {item.clipsCount !== 1 ? "s" : ""}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">
                              No clips yet
                            </span>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </details>
          )}
        </TabsContent>

        <TabsContent value="clips" aria-label="Clips">
          <div className="flex flex-col gap-6">
            <Card>
              <CardHeader>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <CardTitle>Clips from your sources</CardTitle>
                    <CardDescription>
                      Every clip here was approved by you before it rendered.
                      Playback and download links are signed for one hour.
                    </CardDescription>
                  </div>
                  <Badge variant="outline">
                    <ArrowUpRight aria-hidden="true" />
                    9:16 · captioned
                  </Badge>
                </div>
              </CardHeader>
              <CardContent>
                <FinishedClips clips={finishedClips} />
              </CardContent>
            </Card>

            {clips.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle>Earlier uploads</CardTitle>
                  <CardDescription>
                    Clips from the single-shot upload flow that predates source
                    scanning. They are kept as they are; new clips come from a
                    reviewed source.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <ClipDisplay clips={clips} />
                </CardContent>
              </Card>
            )}
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
