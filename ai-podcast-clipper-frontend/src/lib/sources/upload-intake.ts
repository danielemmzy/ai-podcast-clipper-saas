/**
 * Upload intake rules (T-014).
 *
 * Everything here is pure: no S3, no Prisma, no env. The server action and the
 * React reducer both call these functions, so the browser and the backend agree
 * on what a valid upload is. The browser check is a courtesy; the backend check
 * is the one that counts, and the HEAD verification after the PUT is the only
 * thing allowed to declare an upload complete.
 */

/* ------------------------------------------------------------- constants */

/** 500 MiB, matching the previous uploader's limit. */
export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

/** Longest display name accepted, in characters. */
export const MAX_UPLOAD_NAME_LENGTH = 255;

export const UPLOAD_CONTENT_TYPES = [
  "video/mp4",
  "video/quicktime",
  "audio/mpeg",
  "audio/mp4",
  "audio/wav",
] as const;
export type UploadContentType = (typeof UPLOAD_CONTENT_TYPES)[number];

/** Extension -> content type, used when a browser reports an empty type. */
const EXTENSION_CONTENT_TYPE: Record<string, UploadContentType> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
};

/** Providers normalise a few types; compare through this map. */
const CONTENT_TYPE_ALIASES: Record<string, UploadContentType> = {
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/x-m4a": "audio/mp4",
  "video/x-m4v": "video/mp4",
};

/* --------------------------------------------------------------- errors */

export type UploadValidationCode =
  | "EMPTY_NAME"
  | "EMPTY_FILE"
  | "TOO_LARGE"
  | "UNSUPPORTED_TYPE"
  | "RIGHTS_REQUIRED";

export class UploadValidationError extends Error {
  readonly code: UploadValidationCode;

  constructor(code: UploadValidationCode, message: string) {
    super(message);
    this.name = "UploadValidationError";
    this.code = code;
  }
}

export type UploadVerificationCode =
  | "NOT_UPLOADED"
  | "EMPTY_OBJECT"
  | "SIZE_MISMATCH"
  | "TYPE_MISMATCH";

export class UploadVerificationError extends Error {
  readonly code: UploadVerificationCode;
  readonly expected: { size: number; contentType: string } | null;
  readonly remote: RemoteHead | null;

  constructor(
    code: UploadVerificationCode,
    message: string,
    expected: { size: number; contentType: string } | null,
    remote: RemoteHead | null,
  ) {
    super(message);
    this.name = "UploadVerificationError";
    this.code = code;
    this.expected = expected;
    this.remote = remote;
  }
}

/* ------------------------------------------------------------ validation */

export interface UploadCandidateInput {
  name: string;
  size: number;
  /** The browser's `File.type`; may be empty. */
  contentType: string;
}

export interface ValidatedUpload {
  name: string;
  size: number;
  /** Always one of `UPLOAD_CONTENT_TYPES`. */
  contentType: UploadContentType;
  /** Lower-case extension without the dot; empty when the name has none. */
  extension: string;
}

function baseContentType(value: string): string {
  return value.split(";")[0]?.trim().toLowerCase() ?? "";
}

function normaliseContentType(value: string): string {
  const base = baseContentType(value);
  return CONTENT_TYPE_ALIASES[base] ?? base;
}

/**
 * Only an upload still waiting for confirmation (or already confirmed) may be
 * marked READY. Re-confirming a source that has moved into scanning, review or
 * a finished state must never move it backwards to READY.
 */
export function canConfirmUploadStatus(status: string): boolean {
  return status === "CREATED" || status === "READY";
}

export function isUploadContentType(value: string): value is UploadContentType {
  return (UPLOAD_CONTENT_TYPES as readonly string[]).includes(
    normaliseContentType(value),
  );
}

/**
 * Validate a file the browser selected. Throws `UploadValidationError`; callers
 * that want a result union catch it and read `code`.
 */
export function validateUploadCandidate(
  input: UploadCandidateInput,
): ValidatedUpload {
  const name = input.name.trim();

  if (name === "") {
    throw new UploadValidationError(
      "EMPTY_NAME",
      "The file has no name; choose a file rather than renaming it afterwards.",
    );
  }
  if (name.length > MAX_UPLOAD_NAME_LENGTH) {
    throw new UploadValidationError(
      "EMPTY_NAME",
      `The file name is longer than ${MAX_UPLOAD_NAME_LENGTH} characters.`,
    );
  }
  if (!Number.isFinite(input.size) || !Number.isInteger(input.size)) {
    throw new UploadValidationError(
      "EMPTY_FILE",
      "The file size could not be read; the file may be empty or still being written.",
    );
  }
  if (input.size <= 0) {
    throw new UploadValidationError(
      "EMPTY_FILE",
      "The selected file is empty.",
    );
  }
  if (input.size > MAX_UPLOAD_BYTES) {
    throw new UploadValidationError(
      "TOO_LARGE",
      `The file is ${formatBytes(input.size)}; the limit is ${formatBytes(MAX_UPLOAD_BYTES)}.`,
    );
  }

  const dot = name.lastIndexOf(".");
  const extension =
    dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";

  let contentType = normaliseContentType(input.contentType);
  if (contentType === "" || contentType === "application/octet-stream") {
    contentType = EXTENSION_CONTENT_TYPE[extension] ?? "";
  }

  if (!isUploadContentType(contentType)) {
    throw new UploadValidationError(
      "UNSUPPORTED_TYPE",
      `Unsupported file type${contentType === "" ? "" : ` (${contentType})`}. ` +
        `Accepted: ${Object.keys(EXTENSION_CONTENT_TYPE)
          .map((item) => `.${item}`)
          .join(", ")}.`,
    );
  }

  return {
    name,
    size: input.size,
    contentType: normaliseContentType(contentType) as UploadContentType,
    extension,
  };
}

export function assertRightsConfirmed(confirmed: boolean): void {
  if (!confirmed) {
    throw new UploadValidationError(
      "RIGHTS_REQUIRED",
      "Confirm that you own this recording or have permission to process it.",
    );
  }
}

/* ----------------------------------------------------------- verification */

export interface RemoteHead {
  /** Object size reported by the storage provider. */
  bytes: number;
  /** Provider-reported content type; may be absent. */
  contentType?: string | null;
}

function isOpaqueContentType(value: string): boolean {
  const base = baseContentType(value);
  return base === "" || base === "application/octet-stream";
}

/**
 * The backend's proof that the PUT landed. A presigned URL only proves the
 * client was allowed to write; it does not prove the object exists, has the
 * expected size, or was stored with the type we signed.
 *
 * Throws `UploadVerificationError`. Returning normally is the only signal that
 * an upload may be recorded and shown as ready.
 */
export function verifyUploadedObject(
  expected: { size: number; contentType: string },
  head: RemoteHead | null,
): void {
  if (head === null) {
    throw new UploadVerificationError(
      "NOT_UPLOADED",
      "Storage has no object at the expected key; the upload did not land.",
      expected,
      null,
    );
  }
  if (!Number.isFinite(head.bytes) || head.bytes <= 0) {
    throw new UploadVerificationError(
      "EMPTY_OBJECT",
      "Storage reports an empty object; upload the file again.",
      expected,
      head,
    );
  }
  if (head.bytes !== expected.size) {
    throw new UploadVerificationError(
      "SIZE_MISMATCH",
      `Storage reports ${head.bytes} bytes but ${expected.size} were uploaded.`,
      expected,
      head,
    );
  }
  if (
    expected.contentType !== "" &&
    head.contentType !== undefined &&
    head.contentType !== null
  ) {
    const remote = normaliseContentType(head.contentType);
    if (
      !isOpaqueContentType(remote) &&
      remote !== normaliseContentType(expected.contentType)
    ) {
      throw new UploadVerificationError(
        "TYPE_MISMATCH",
        `Storage stored this as ${remote}, not ${expected.contentType}.`,
        expected,
        head,
      );
    }
  }
}

/* ---------------------------------------------------------------- results */

/** Every failure the intake actions return, so the UI can branch on `code`. */
export interface SourceIntakeFailure {
  ok: false;
  code: string;
  message: string;
}

export interface BeginUploadSuccess {
  ok: true;
  sourceId: string;
  key: string;
  signedUrl: string;
  expiresInSec: number;
}

export type BeginUploadResult = BeginUploadSuccess | SourceIntakeFailure;

export type ConfirmUploadResult =
  | { ok: true; sourceId: string }
  | SourceIntakeFailure;

export type CreateUrlSourceResult =
  | { ok: true; sourceId: string }
  | SourceIntakeFailure;

/* ----------------------------------------------------------------- utils */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;

  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const rendered = value >= 10 ? Math.round(value) : value.toFixed(1);
  return `${rendered} ${units[index]}`;
}
