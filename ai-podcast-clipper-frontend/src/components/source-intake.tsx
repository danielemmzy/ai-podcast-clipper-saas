"use client";

/**
 * Upload-source intake (T-014).
 *
 * The UI mirrors the reducer exactly: a file is selected, rights are confirmed,
 * the browser PUTs straight to storage while reporting progress, and then the
 * backend verifies the object. "Ready" is never shown from the PUT's 200 alone —
 * only from `CONFIRMED`, which the server action returns after a successful
 * HEAD and artifact write.
 *
 * XHR is used instead of `fetch` because only XHR reports upload progress.
 */

import { useReducer, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Dropzone, { type DropzoneState } from "shadcn-dropzone";
import {
  CheckCircle2,
  FileAudio,
  FileVideo,
  Loader2,
  ShieldAlert,
  UploadCloud,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";

import { beginSourceUpload, confirmSourceUpload } from "~/actions/sources";
import {
  canStart,
  initialIntakeState,
  intakeReducer,
  isReady,
  retryMode,
} from "~/lib/sources/intake-machine";
import { MAX_UPLOAD_BYTES, formatBytes } from "~/lib/sources/upload-intake";

import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

function putWithProgress(input: {
  url: string;
  file: File;
  contentType: string;
  onProgress: (fraction: number) => void;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", input.url);
    xhr.setRequestHeader("Content-Type", input.contentType);

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        input.onProgress(event.loaded / event.total);
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(
          new Error(
            `Storage rejected the upload (HTTP ${xhr.status}). Nothing was saved.`,
          ),
        );
      }
    };
    xhr.onerror = () => {
      reject(
        new Error(
          "The upload connection failed. Check your network, then try again.",
        ),
      );
    };
    xhr.onabort = () => reject(new Error("The upload was cancelled."));
    xhr.send(input.file);
  });
}

export function SourceIntake() {
  const [state, dispatch] = useReducer(intakeReducer, initialIntakeState);
  const [submitting, setSubmitting] = useState(false);
  const fileRef = useRef<File | null>(null);
  const router = useRouter();

  const busy = state.status === "uploading" || state.status === "confirming";
  const ready = isReady(state);
  const mode = retryMode(state);

  const runConfirm = async (sourceId: string) => {
    try {
      const result = await confirmSourceUpload(sourceId);
      if (result.ok) {
        dispatch({ type: "CONFIRMED", sourceId: result.sourceId });
        toast.success("Source ready", {
          description:
            "Storage verified the upload. Nothing renders until you approve clips.",
        });
        router.refresh();
      } else {
        dispatch({
          type: "FAIL",
          code: result.code,
          message: result.message,
          phase: "confirm",
        });
      }
    } catch (error) {
      dispatch({
        type: "FAIL",
        code: "CONFIRM_FAILED",
        message:
          error instanceof Error
            ? error.message
            : "The upload could not be verified. Try again.",
        phase: "confirm",
      });
    }
  };

  const startUpload = async () => {
    if (!canStart(state)) return;
    const file = fileRef.current;
    const selected = state.file;
    if (file === null || selected === null) {
      dispatch({
        type: "FAIL",
        code: "NO_FILE",
        message: "Choose a file before starting the upload.",
        phase: null,
      });
      return;
    }

    dispatch({ type: "START" });
    setSubmitting(true);

    try {
      const begin = await beginSourceUpload({
        filename: selected.name,
        contentType: selected.contentType,
        sizeBytes: selected.size,
        rightsConfirmed: state.rightsConfirmed,
      });
      if (!begin.ok) {
        dispatch({
          type: "FAIL",
          code: begin.code,
          message: begin.message,
          phase: "upload",
        });
        return;
      }

      try {
        await putWithProgress({
          url: begin.signedUrl,
          file,
          contentType: selected.contentType,
          onProgress: (fraction) =>
            dispatch({ type: "PROGRESS", loaded: fraction, total: 1 }),
        });
      } catch (error) {
        dispatch({
          type: "FAIL",
          code: "UPLOAD_FAILED",
          message:
            error instanceof Error
              ? error.message
              : "The upload failed. Try again.",
          phase: "upload",
        });
        return;
      }

      // Bytes are in storage, but that is not proof. Enter `confirming` and ask
      // the backend to HEAD the object before anything says "ready".
      dispatch({ type: "UPLOADED", sourceId: begin.sourceId });
      await runConfirm(begin.sourceId);
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetry = () => {
    if (mode === "confirm" && state.sourceId !== null) {
      dispatch({ type: "RETRY_CONFIRM" });
      void runConfirm(state.sourceId);
      return;
    }
    void startUpload();
  };

  const handleReset = () => {
    fileRef.current = null;
    dispatch({ type: "RESET" });
  };

  const percent = Math.round(state.progress * 100);

  return (
    <div className="space-y-5">
      {ready ? (
        <div className="flex items-start gap-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-100">
          <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0" />
          <div className="space-y-1">
            <p className="font-medium">Source ready</p>
            <p className="text-sm">
              {state.file?.name ?? "Upload"} was verified by storage. Candidate
              generation still requires your review and approval.
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={handleReset}
            >
              Upload another
            </Button>
          </div>
        </div>
      ) : (
        <>
          <Dropzone
            onDrop={(files) => {
              const file = files[0];
              if (file === undefined) return;
              fileRef.current = file;
              dispatch({
                type: "SELECT_FILE",
                file: {
                  name: file.name,
                  size: file.size,
                  contentType: file.type,
                },
              });
            }}
            accept={{
              "video/mp4": [".mp4"],
              "video/quicktime": [".mov"],
              "audio/mpeg": [".mp3"],
              "audio/mp4": [".m4a"],
              "audio/wav": [".wav"],
            }}
            maxSize={MAX_UPLOAD_BYTES}
            disabled={busy}
            maxFiles={1}
          >
            {(_dropzone: DropzoneState) => (
              <div className="flex flex-col items-center justify-center space-y-4 rounded-lg p-8 text-center">
                <UploadCloud className="text-muted-foreground h-12 w-12" />
                <p className="font-medium">Drag and drop your recording</p>
                <p className="text-muted-foreground text-sm">
                  or click to browse — MP4, MOV, MP3, M4A or WAV up to{" "}
                  {formatBytes(MAX_UPLOAD_BYTES)}
                </p>
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  className="cursor-pointer"
                  disabled={busy}
                >
                  Select file
                </Button>
              </div>
            )}
          </Dropzone>

          {state.file !== null && (
            <div className="flex items-center gap-3 rounded-md border p-3 text-sm">
              {state.file.contentType.startsWith("audio/") ? (
                <FileAudio className="text-muted-foreground h-5 w-5 shrink-0" />
              ) : (
                <FileVideo className="text-muted-foreground h-5 w-5 shrink-0" />
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{state.file.name}</p>
                <p className="text-muted-foreground">
                  {formatBytes(state.file.size)} · {state.file.contentType}
                </p>
              </div>
              {!busy && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleReset}
                >
                  Clear
                </Button>
              )}
            </div>
          )}

          {(state.status === "uploading" || state.status === "confirming") && (
            <div className="space-y-2">
              <div className="text-muted-foreground flex items-center justify-between text-sm">
                <span className="flex items-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {state.status === "uploading"
                    ? "Uploading to storage"
                    : "Verifying with storage"}
                </span>
                <span>
                  {state.status === "uploading" ? `${percent}%` : "checking"}
                </span>
              </div>
              <div className="bg-muted h-2 w-full overflow-hidden rounded-full">
                <div
                  className="bg-primary h-full rounded-full transition-all duration-200"
                  style={{ width: `${percent}%` }}
                />
              </div>
              {state.status === "confirming" && (
                <p className="text-muted-foreground text-xs">
                  Upload received. Waiting for the backend to confirm the stored
                  object — this is not complete yet.
                </p>
              )}
            </div>
          )}

          <div className="flex items-start gap-3 rounded-md border p-3">
            <input
              id="source-rights"
              type="checkbox"
              className="border-input mt-0.5 h-4 w-4 rounded"
              checked={state.rightsConfirmed}
              disabled={busy}
              onChange={(event) =>
                dispatch({
                  type: "SET_RIGHTS",
                  confirmed: event.target.checked,
                })
              }
            />
            <div className="space-y-1">
              <Label htmlFor="source-rights" className="font-medium">
                I own this recording or have permission to process it
              </Label>
              <p className="text-muted-foreground text-xs">
                Only upload content you have the rights to use. Deleting the
                stored source later can make its clips unrecoverable.
              </p>
            </div>
          </div>

          {state.error !== null && (
            <div className="border-destructive/40 bg-destructive/5 text-destructive flex items-start gap-3 rounded-md border p-3 text-sm">
              <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="space-y-1">
                <p className="font-medium">{state.error.message}</p>
                <p className="text-muted-foreground text-xs">
                  Code: {state.error.code}
                </p>
                {mode !== null && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-1"
                    onClick={handleRetry}
                  >
                    {mode === "confirm" ? "Retry verification" : "Retry upload"}
                  </Button>
                )}
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-4">
            <p className="text-muted-foreground text-xs">
              {state.rightsConfirmed
                ? "Ready to upload. Verification happens after the transfer."
                : "Confirm the rights above to enable upload."}
            </p>
            <Button
              type="button"
              disabled={!canStart(state) || submitting || busy}
              onClick={() => void startUpload()}
            >
              {busy ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  {state.status === "confirming" ? "Verifying…" : "Uploading…"}
                </>
              ) : (
                "Upload source"
              )}
            </Button>
          </div>
        </>
      )}

      <div className="space-y-2 rounded-md border border-dashed p-4">
        <div className="flex items-center gap-2">
          <ShieldAlert className="text-muted-foreground h-4 w-4" />
          <p className="text-sm font-medium">Add from a URL</p>
          <Badge variant="outline">Unavailable</Badge>
        </div>
        <Input
          disabled
          placeholder="https://www.youtube.com/watch?v=… or https://www.twitch.tv/videos/…"
          aria-label="Source URL (unavailable)"
        />
        <p className="text-muted-foreground text-xs">
          YouTube and Twitch ingestion needs yt-dlp, which is not installed yet.
          This stays disabled until the download is approved (O-05) and the
          adapters land (T-012/T-013). Nothing is fetched from these links
          today.
        </p>
      </div>
    </div>
  );
}
