"use client";

/**
 * Clips rendered from a source in this pipeline.
 *
 * Unlike the legacy upload clips, these are not presigned when the page renders:
 * a page showing twenty clips would otherwise mint twenty URLs nobody watches.
 * The URL is requested on play or download, through the same
 * `getCandidatePlaybackUrl` action the review screen uses, which re-checks
 * ownership and completion on the server.
 *
 * Every failure is shown with the server's own reason — "not rendered",
 * "the clip is missing from storage" — rather than a generic retry, because
 * those need different fixes.
 */

import { Download, Film, Loader2, Play } from "lucide-react";
import { useState } from "react";

import { getCandidatePlaybackUrl } from "~/actions/playback";
import type { FinishedClipRow } from "~/server/clips-service";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { EmptyState } from "~/components/ui/empty-state";

function clock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${rest.toString().padStart(2, "0")}`;
}

function FinishedClipCard({ clip }: { clip: FinishedClipRow }) {
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const resolve = async (): Promise<string | null> => {
    if (url !== null) return url;
    setBusy(true);
    setError(null);
    try {
      const result = await getCandidatePlaybackUrl(clip.candidateId);
      if (result.ok) {
        setUrl(result.url);
        return result.url;
      }
      setError(result.message);
      return null;
    } catch {
      setError("Could not reach the server. Try again.");
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async () => {
    const signed = await resolve();
    if (signed === null) return;
    const link = document.createElement("a");
    link.href = signed;
    link.download = `${clip.title.slice(0, 60) || "clip"}.mp4`;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div className="border-border bg-card flex flex-col overflow-hidden rounded-2xl border shadow-[var(--shadow-panel)]">
      <div className="relative aspect-[9/16] w-full bg-[oklch(0.12_0.004_70)]">
        {url !== null ? (
          <video
            src={url}
            controls
            playsInline
            preload="metadata"
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="text-muted-foreground flex h-full w-full flex-col items-center justify-center gap-2">
            <Film className="size-8 opacity-40" aria-hidden="true" />
            <span className="numeric text-xs">
              {clock(clip.startSec)}–{clock(clip.endSec)}
            </span>
          </div>
        )}
      </div>

      <div className="flex flex-1 flex-col gap-2 p-4">
        <div className="flex items-start justify-between gap-2">
          <p className="text-foreground line-clamp-2 text-sm font-medium">
            {clip.title}
          </p>
          <Badge variant="success">Ready</Badge>
        </div>
        <p className="text-muted-foreground line-clamp-1 text-xs">
          {clip.sourceTitle} · {clock(clip.startSec)}–{clock(clip.endSec)}
        </p>
        {error !== null && (
          <p className="text-destructive text-xs leading-relaxed" role="alert">
            {error}
          </p>
        )}
        <div className="mt-auto flex gap-2 pt-2">
          <Button
            size="sm"
            variant="outline"
            className="flex-1"
            disabled={busy || url !== null}
            onClick={() => void resolve()}
          >
            {busy ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Play className="size-4" aria-hidden="true" />
            )}
            {url === null ? "Play" : "Playing"}
          </Button>
          <Button
            size="sm"
            className="flex-1"
            disabled={busy}
            onClick={() => void handleDownload()}
          >
            <Download className="size-4" aria-hidden="true" />
            Download
          </Button>
        </div>
      </div>
    </div>
  );
}

export function FinishedClips({ clips }: { clips: FinishedClipRow[] }) {
  if (clips.length === 0) {
    return (
      <EmptyState
        icon={<Film className="size-5" />}
        title="No rendered clips yet"
        description="Approve a candidate on a source page and render it. Finished clips appear here, ready to play or download."
      />
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {clips.map((clip) => (
        <FinishedClipCard key={clip.candidateId} clip={clip} />
      ))}
    </div>
  );
}
