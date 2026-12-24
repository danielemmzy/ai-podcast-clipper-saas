"use client";

/**
 * URL intake for public YouTube videos and Twitch VODs.
 *
 * The server action does the real work: it parses, probes through yt-dlp and
 * creates the Source. This component only decides what to *show*, and it never
 * shows "added" before the action returned `ok` — a probe that refuses an
 * unavailable, live or DRM-protected VOD is reported verbatim.
 *
 * Two rules from the product, enforced here so the operator is not surprised
 * later: the rights confirmation is required, and nothing is downloaded for a
 * URL source — audio is fetched per chunk, so no original is persisted.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Link2, Loader2, ShieldAlert, XCircle } from "lucide-react";
import { toast } from "sonner";

import { createUrlSource } from "~/actions/sources";
import { detectSourceKind } from "~/lib/sources/url";

import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Outcome =
  | { kind: "idle" }
  | { kind: "added"; sourceId: string }
  | { kind: "failed"; code: string; message: string };

export function SourceUrlIntake() {
  const [url, setUrl] = useState("");
  const [rights, setRights] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>({ kind: "idle" });
  const router = useRouter();

  const detected = url.trim() === "" ? null : detectSourceKind(url);
  const canSubmit = !submitting && rights && detected !== null;

  const submit = async () => {
    if (!canSubmit || detected === null) return;
    setSubmitting(true);
    setOutcome({ kind: "idle" });
    try {
      const result = await createUrlSource({
        kind: detected,
        url: url.trim(),
        rightsConfirmed: rights,
      });
      if (result.ok) {
        setOutcome({ kind: "added", sourceId: result.sourceId });
        setUrl("");
        setRights(false);
        toast.success("Source added", {
          description:
            "Nothing is processed until you start the scan on the source page.",
        });
        router.refresh();
        return;
      }
      setOutcome({ kind: "failed", code: result.code, message: result.message });
    } catch (error) {
      setOutcome({
        kind: "failed",
        code: "REQUEST_FAILED",
        message:
          error instanceof Error
            ? error.message
            : "The link could not be checked. Try again.",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="border-border bg-surface-2/15 rounded-xl border border-dashed p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="border-border bg-surface-2 text-muted-foreground flex size-7 items-center justify-center rounded-md border">
          <Link2 className="size-3.5" aria-hidden="true" />
        </span>
        <p className="text-foreground text-sm font-medium">Add from a URL</p>
        {detected !== null && (
          <span className="border-primary/30 bg-primary-soft text-foreground rounded-md border px-2 py-0.5 text-[11px] font-medium">
            {detected === "YOUTUBE" ? "YouTube" : "Twitch VOD"}
          </span>
        )}
      </div>

      <div className="mt-3 space-y-3">
        <Input
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
            if (outcome.kind !== "idle") setOutcome({ kind: "idle" });
          }}
          disabled={submitting}
          placeholder="https://www.youtube.com/watch?v=… or https://www.twitch.tv/videos/…"
          aria-label="Source URL"
          aria-invalid={url.trim() !== "" && detected === null}
          aria-describedby={
            url.trim() !== "" && detected === null
              ? "source-url-error"
              : undefined
          }
        />

        {url.trim() !== "" && detected === null && (
          <p id="source-url-error" role="alert" className="text-destructive text-xs">
            Only public youtube.com, youtu.be and twitch.tv/videos links are
            supported. Playlists, clips and live channels are not sources.
          </p>
        )}

        <div className="flex items-start gap-3">
          <input
            id="url-rights"
            type="checkbox"
            className="accent-primary mt-0.5 size-4 shrink-0 cursor-pointer rounded"
            checked={rights}
            disabled={submitting}
            onChange={(event) => setRights(event.target.checked)}
          />
          <Label
            htmlFor="url-rights"
            className="cursor-pointer text-xs leading-relaxed font-normal"
          >
            I have the right to process this recording. The video itself is not
            stored: only audio, the transcript and the clips you approve.
          </Label>
        </div>

        {outcome.kind === "added" && (
          <p className="border-success/25 bg-success/8 text-foreground flex items-start gap-2 rounded-lg border p-3 text-xs">
            <CheckCircle2
              className="text-success mt-0.5 size-3.5 shrink-0"
              aria-hidden="true"
            />
            Source added. Open it to start the scan.
          </p>
        )}

        {outcome.kind === "failed" && (
          <div className="border-destructive/35 bg-destructive/8 flex items-start gap-2 rounded-lg border p-3 text-xs">
            <XCircle
              className="text-destructive mt-0.5 size-3.5 shrink-0"
              aria-hidden="true"
            />
            <div className="min-w-0 space-y-1">
              <p className="text-foreground">{outcome.message}</p>
              <p className="text-muted-foreground font-mono text-[11px]">
                Code: {outcome.code}
              </p>
              {outcome.code === "UNSUPPORTED" && (
                <p className="text-muted-foreground flex items-start gap-1.5">
                  <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  URL ingestion needs the approved yt-dlp binary and the portable
                  FFmpeg pair on this machine.
                </p>
              )}
            </div>
          </div>
        )}

        <Button
          type="button"
          size="sm"
          disabled={!canSubmit}
          onClick={() => void submit()}
        >
          {submitting ? (
            <>
              <Loader2 className="animate-spin" aria-hidden="true" />
              Checking link…
            </>
          ) : (
            "Add source"
          )}
        </Button>
      </div>
    </div>
  );
}
