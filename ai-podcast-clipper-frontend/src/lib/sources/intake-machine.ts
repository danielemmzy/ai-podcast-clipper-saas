/**
 * The upload intake state machine (T-014).
 *
 * The rule the UI must never break: **an upload is not ready until the backend
 * says so.** `ready` is therefore reachable only through `CONFIRMED`, and
 * `CONFIRMED` is accepted only from `confirming` — the state entered when the
 * PUT has finished but storage has not yet been checked.
 *
 * The reducer is pure and has no timers. The component drives it:
 *
 *   idle --SELECT_FILE--> idle --START--> uploading --PROGRESS--> uploading
 *   uploading --UPLOADED--> confirming --CONFIRMED--> ready
 *   uploading|confirming --FAIL--> error --START/RETRY_CONFIRM--> ...
 *
 * Any other transition is ignored, so a stray progress event after `UPLOADED`
 * cannot resurrect a stale upload or fake a completion.
 */

import {
  UploadValidationError,
  validateUploadCandidate,
  type ValidatedUpload,
} from "./upload-intake.ts";

export type IntakeStatus =
  | "idle"
  | "uploading"
  | "confirming"
  | "ready"
  | "error";

export type IntakePhase = "upload" | "confirm";

export interface IntakeFile {
  name: string;
  size: number;
  contentType: string;
  extension: string;
}

export interface IntakeError {
  code: string;
  message: string;
  /** Which step failed, so retry can skip a completed upload. */
  phase: IntakePhase | null;
}

export interface IntakeState {
  status: IntakeStatus;
  file: IntakeFile | null;
  rightsConfirmed: boolean;
  /** 0..1, monotonic within one upload. */
  progress: number;
  /** Set by `CONFIRMED`; survives a failed confirmation so retry can resume. */
  sourceId: string | null;
  error: IntakeError | null;
}

export const initialIntakeState: IntakeState = {
  status: "idle",
  file: null,
  rightsConfirmed: false,
  progress: 0,
  sourceId: null,
  error: null,
};

export type IntakeAction =
  | {
      type: "SELECT_FILE";
      file: { name: string; size: number; contentType: string };
    }
  | { type: "SET_RIGHTS"; confirmed: boolean }
  | { type: "START" }
  | { type: "PROGRESS"; loaded: number; total: number }
  | { type: "UPLOADED"; sourceId: string }
  | { type: "RETRY_CONFIRM" }
  | { type: "CONFIRMED"; sourceId: string }
  | { type: "FAIL"; code: string; message: string; phase: IntakePhase | null }
  | { type: "RESET" };

function toIntakeFile(file: ValidatedUpload): IntakeFile {
  return {
    name: file.name,
    size: file.size,
    contentType: file.contentType,
    extension: file.extension,
  };
}

function isBusy(status: IntakeStatus): boolean {
  return status === "uploading" || status === "confirming";
}

function clampProgress(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function intakeReducer(
  state: IntakeState,
  action: IntakeAction,
): IntakeState {
  switch (action.type) {
    case "SELECT_FILE": {
      if (isBusy(state.status) || state.status === "ready") return state;
      try {
        const validated = validateUploadCandidate(action.file);
        return {
          ...initialIntakeState,
          rightsConfirmed: state.rightsConfirmed,
          file: toIntakeFile(validated),
        };
      } catch (error) {
        const message =
          error instanceof UploadValidationError
            ? error.message
            : "The selected file could not be validated.";
        const code =
          error instanceof UploadValidationError ? error.code : "INVALID_FILE";
        return {
          ...initialIntakeState,
          rightsConfirmed: state.rightsConfirmed,
          error: { code, message, phase: null },
        };
      }
    }

    case "SET_RIGHTS": {
      if (isBusy(state.status) || state.status === "ready") return state;
      return { ...state, rightsConfirmed: action.confirmed };
    }

    case "START": {
      if (isBusy(state.status) || state.status === "ready") return state;
      if (state.file === null) {
        return {
          ...state,
          status: "error",
          error: {
            code: "NO_FILE",
            message: "Choose a file before starting the upload.",
            phase: null,
          },
        };
      }
      if (!state.rightsConfirmed) {
        return {
          ...state,
          status: "error",
          error: {
            code: "RIGHTS_REQUIRED",
            message:
              "Confirm that you own this recording or have permission to process it.",
            phase: null,
          },
        };
      }
      return {
        ...state,
        status: "uploading",
        progress: 0,
        sourceId: null,
        error: null,
      };
    }

    case "PROGRESS": {
      if (state.status !== "uploading") return state;
      const fraction =
        action.total > 0 ? action.loaded / action.total : state.progress;
      return {
        ...state,
        progress: Math.max(state.progress, clampProgress(fraction)),
      };
    }

    case "UPLOADED": {
      if (state.status !== "uploading") return state;
      if (action.sourceId.trim() === "") return state;
      return {
        ...state,
        status: "confirming",
        progress: 1,
        sourceId: action.sourceId,
      };
    }

    case "RETRY_CONFIRM": {
      if (state.status !== "error" || state.sourceId === null) return state;
      return { ...state, status: "confirming", progress: 1, error: null };
    }

    case "CONFIRMED": {
      if (state.status !== "confirming") return state;
      if (action.sourceId.trim() === "") return state;
      return {
        ...state,
        status: "ready",
        progress: 1,
        sourceId: action.sourceId,
        error: null,
      };
    }

    case "FAIL": {
      if (state.status === "ready") return state;
      return {
        ...state,
        status: "error",
        error: {
          code: action.code,
          message: action.message,
          phase: action.phase,
        },
      };
    }

    case "RESET":
      return initialIntakeState;

    default:
      return state;
  }
}

/** The primary button is enabled only when a complete upload could start. */
export function canStart(state: IntakeState): boolean {
  return (
    (state.status === "idle" || state.status === "error") &&
    state.file !== null &&
    state.rightsConfirmed
  );
}

/**
 * `"confirm"` means the bytes are already in storage and only verification
 * failed, so retry must not upload them again.
 */
export function retryMode(state: IntakeState): IntakePhase | null {
  if (state.status !== "error" || state.error === null) return null;
  if (state.error.phase === "confirm" && state.sourceId !== null) {
    return "confirm";
  }
  if (state.error.phase === "upload" && state.file !== null) return "upload";
  return null;
}

/** A ready source is the only thing that may be described as complete. */
export function isReady(state: IntakeState): boolean {
  return state.status === "ready" && state.sourceId !== null;
}
