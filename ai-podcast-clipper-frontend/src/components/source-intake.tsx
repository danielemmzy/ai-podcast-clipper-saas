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
import { useDropzone } from "react-dropzone";
import {
  CheckCircle2,
  FileAudio,
  FileVideo,
  Loader2,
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

import { Button } from "./ui/button";
import { Label } from "./ui/label";
import { SourceUrlIntake } from "./source-url-intake";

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

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop: (files) => {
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
    },
    onDropRejected: (rejections) => {
      const file = rejections[0]?.file;
      if (file === undefined) return;
      fileRef.current = null;
      // Validate through the same reducer so the operator sees the exact
      // reason (unsupported type, empty file, too large) instead of silence.
      dispatch({
        type: "SELECT_FILE",
        file: {
          name: file.name,
          size: file.size,
          contentType: file.type,
        },
      });
    },
    accept: {
      "video/mp4": [".mp4"],
      "video/quicktime": [".mov"],
      "audio/mpeg": [".mp3"],
      "audio/mp4": [".m4a"],
      "audio/wav": [".wav"],
    },
    maxSize: MAX_UPLOAD_BYTES,
    disabled: busy,
    maxFiles: 1,
    multiple: false,
  });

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
        <div className="animate-scale-in border-success/25 bg-success/8 rounded-xl border p-4">
          <div className="flex items-start gap-3">
            <span className="border-success/30 bg-success/12 text-success flex size-9 shrink-0 items-center justify-center rounded-lg border">
              <CheckCircle2 className="size-[18px]" aria-hidden="true" />
            </span>
            <div className="min-w-0 space-y-1">
              <p className="text-foreground text-sm font-medium">
                Source ready
              </p>
              <p className="text-muted-foreground text-sm leading-relaxed">
                {state.file?.name ?? "Upload"} was verified by storage.
                Candidate generation still requires your review and approval.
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
        </div>
      ) : (
        <>
          <div
            {...getRootProps({
              role: "button",
              "aria-label": "Choose a recording file to upload",
              "aria-describedby": "source-upload-hint",
              "aria-disabled": busy ? "true" : undefined,
              className: `flex min-h-[200px] w-full cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed bg-surface-2/25 px-6 py-8 text-center transition-[border-color,background-color] duration-200 hover:border-primary/45 hover:bg-surface-2/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
                isDragActive
                  ? "border-primary bg-primary/10"
                  : "border-border-strong"
              } ${busy ? "cursor-not-allowed opacity-60" : ""}`,
            })}
          >
            <input
              {...getInputProps({
                "aria-label": "Recording file",
              })}
            />
            <div className="flex flex-col items-center justify-center gap-4">
              <span className="border-primary/25 bg-primary-soft text-primary relative flex size-14 items-center justify-center rounded-2xl border shadow-[0_1px_0_0_oklch(1_0_0/0.08)_inset,0_12px_32px_-18px_oklch(0.8_0.135_78/0.8)]">
                <UploadCloud className="size-6" aria-hidden="true" />
                <span
                  aria-hidden="true"
                  className="absolute inset-0 rounded-2xl ring-1 ring-white/5 ring-inset"
                />
              </span>
              <div className="space-y-1">
                <p className="text-foreground text-sm font-medium">
                  Drag and drop your recording
                </p>
                <p
                  id="source-upload-hint"
                  className="text-muted-foreground text-xs"
                >
                  MP4, MOV, MP3, M4A or WAV · up to{" "}
                  {formatBytes(MAX_UPLOAD_BYTES)}
                </p>
              </div>
              <span className="border-border bg-surface-2 text-foreground inline-flex h-8 items-center rounded-md border px-3 text-[13px] font-medium shadow-[inset_0_1px_0_0_oklch(1_0_0/0.05)]">
                Browse files
              </span>
            </div>
          </div>

          {state.file !== null && (
            <div className="well flex items-center gap-3 rounded-xl p-3">
              <span className="border-border bg-surface-2 text-muted-foreground flex size-9 shrink-0 items-center justify-center rounded-lg border">
                {state.file.contentType.startsWith("audio/") ? (
                  <FileAudio className="size-4" aria-hidden="true" />
                ) : (
                  <FileVideo className="size-4" aria-hidden="true" />
                )}
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-foreground truncate text-sm font-medium">
                  {state.file.name}
                </p>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  <span className="numeric">
                    {formatBytes(state.file.size)}
                  </span>{" "}
                  · {state.file.contentType}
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
            <div className="space-y-2" role="status" aria-live="polite">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-foreground inline-flex items-center gap-2 font-medium">
                  <Loader2
                    className="text-primary size-3.5 animate-spin"
                    aria-hidden="true"
                  />
                  {state.status === "uploading"
                    ? "Uploading to storage"
                    : "Verifying with storage"}
                </span>
                <span className="numeric text-muted-foreground">
                  {state.status === "uploading" ? `${percent}%` : "checking"}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={
                  state.status === "uploading"
                    ? "Upload progress"
                    : "Verifying upload with storage"
                }
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={state.status === "uploading" ? percent : undefined}
                aria-valuetext={
                  state.status === "uploading" ? `${percent}%` : "checking"
                }
                className="shimmer-track bg-surface-3 h-2 w-full rounded-full"
              >
                <div
                  className="relative h-full overflow-hidden rounded-full [background-image:var(--gradient-primary)] transition-[width] duration-300 ease-[var(--ease-out-expo)]"
                  style={{ width: `${percent}%` }}
                >
                  {state.status === "uploading" && (
                    <span className="shimmer-bar" aria-hidden="true" />
                  )}
                </div>
              </div>
              {state.status === "confirming" && (
                <p className="text-muted-foreground text-xs leading-relaxed">
                  Upload received. Waiting for the backend to confirm the stored
                  object — this is not complete yet.
                </p>
              )}
            </div>
          )}

          <div
            className={`flex items-start gap-3 rounded-xl border p-3.5 transition-colors duration-200 ${
              state.rightsConfirmed
                ? "border-primary/30 bg-primary-soft"
                : "border-border bg-surface-2/30"
            }`}
          >
            <input
              id="source-rights"
              type="checkbox"
              className="accent-primary focus-visible:ring-ring focus-visible:ring-offset-background mt-0.5 size-4 shrink-0 cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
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
              <Label
                htmlFor="source-rights"
                className="cursor-pointer text-sm font-medium"
              >
                I own this recording or have permission to process it
              </Label>
              <p className="text-muted-foreground text-xs leading-relaxed">
                Only upload content you have the rights to use. Deleting the
                stored source later can make its clips unrecoverable.
              </p>
            </div>
          </div>

          {state.error !== null && (
            <div
              role="alert"
              className="border-destructive/35 bg-destructive/8 animate-scale-in flex items-start gap-3 rounded-xl border p-3.5 text-sm"
            >
              <XCircle
                className="text-destructive mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <div className="min-w-0 space-y-1">
                <p className="text-foreground font-medium">
                  {state.error.message}
                </p>
                <p className="text-muted-foreground font-mono text-[11px]">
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

          <div className="border-border flex flex-wrap items-center justify-between gap-3 border-t pt-4">
            <p className="text-muted-foreground max-w-xs text-xs leading-relaxed">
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
                  <Loader2 className="animate-spin" aria-hidden="true" />
                  {state.status === "confirming" ? "Verifying…" : "Uploading…"}
                </>
              ) : (
                <>
                  <UploadCloud aria-hidden="true" />
                  Upload source
                </>
              )}
            </Button>
          </div>
        </>
      )}

      <SourceUrlIntake />
    </div>
  );
}
