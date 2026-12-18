"use client";

import type { Clip } from "@prisma/client";
import { Download, Film, Loader2, Play } from "lucide-react";
import { useEffect, useState } from "react";
import { getClipPlayUrl } from "~/actions/generation";
import { formatUtcDate } from "~/lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { EmptyState } from "./ui/empty-state";
import { Skeleton } from "./ui/skeleton";

function ClipCard({ clip }: { clip: Clip }) {
  const [playUrl, setPlayUrl] = useState<string | null>(null);
  const [isLoadingUrl, setIsLoadingUrl] = useState(true);

  useEffect(() => {
    async function fetchPlayUrl() {
      try {
        const result = await getClipPlayUrl(clip.id);
        if (result.succes && result.url) {
          setPlayUrl(result.url);
        } else if (result.error) {
          console.error("Failed to get play url: " + result.error);
        }
      } catch (error) {
        console.error("Failed to get play url", error);
      } finally {
        setIsLoadingUrl(false);
      }
    }

    void fetchPlayUrl();
  }, [clip.id]);

  const handleDownload = () => {
    if (playUrl) {
      const link = document.createElement("a");
      link.href = playUrl;
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  };

  return (
    <div className="group border-border bg-card hover:border-border-strong relative flex flex-col overflow-hidden rounded-2xl border shadow-[var(--shadow-panel)] transition-[transform,border-color,box-shadow] duration-300 ease-[var(--ease-out-expo)] hover:-translate-y-0.5 hover:shadow-[var(--shadow-lg)]">
      <div className="relative aspect-[9/16] w-full overflow-hidden bg-[oklch(0.12_0.004_70)]">
        {isLoadingUrl ? (
          <Skeleton className="absolute inset-0 rounded-none" />
        ) : playUrl ? (
          <video
            src={playUrl}
            controls
            preload="metadata"
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="text-muted-foreground flex h-full w-full flex-col items-center justify-center gap-2">
            <Play className="size-9 opacity-40" aria-hidden="true" />
            <span className="text-[11px]">Preview unavailable</span>
          </div>
        )}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-16 bg-gradient-to-b from-black/45 to-transparent"
        />
        <Badge
          variant="outline"
          className="pointer-events-none absolute top-2.5 left-2.5 border-white/15 bg-black/45 text-white/90 backdrop-blur"
        >
          9:16
        </Badge>
      </div>
      <div className="flex items-center justify-between gap-2 p-3">
        <div className="min-w-0">
          <p className="text-foreground text-xs font-medium">Clip</p>
          <p className="text-muted-foreground truncate text-[11px]">
            {formatUtcDate(clip.createdAt)}
          </p>
        </div>
        <Button
          onClick={handleDownload}
          variant="secondary"
          size="sm"
          disabled={!playUrl}
        >
          {isLoadingUrl ? (
            <Loader2 className="animate-spin" aria-hidden="true" />
          ) : (
            <Download aria-hidden="true" />
          )}
          Download
        </Button>
      </div>
    </div>
  );
}

export function ClipDisplay({ clips }: { clips: Clip[] }) {
  if (clips.length === 0) {
    return (
      <EmptyState
        icon={<Film className="size-5" aria-hidden="true" />}
        title="No clips yet"
        description="Approved candidates appear here once the local render queue has produced and uploaded them."
      />
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {clips.map((clip) => (
        <ClipCard key={clip.id} clip={clip} />
      ))}
    </div>
  );
}
