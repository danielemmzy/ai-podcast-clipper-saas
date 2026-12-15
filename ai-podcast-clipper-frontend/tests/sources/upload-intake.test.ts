import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_UPLOAD_BYTES,
  UploadValidationError,
  UploadVerificationError,
  assertRightsConfirmed,
  formatBytes,
  isUploadContentType,
  validateUploadCandidate,
  verifyUploadedObject,
} from "../../src/lib/sources/upload-intake.ts";

function validationCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof UploadValidationError) return error.code;
    throw error;
  }
  assert.fail("expected validation to throw");
}

function verificationCode(run: () => void): string {
  try {
    run();
  } catch (error) {
    if (error instanceof UploadVerificationError) return error.code;
    throw error;
  }
  assert.fail("expected verification to throw");
}

/* --------------------------------------------------------------- validation */

test("the accepted media types validate with their canonical content type", () => {
  const cases = [
    {
      name: "episode.mp4",
      type: "video/mp4",
      expected: "video/mp4",
      ext: "mp4",
    },
    {
      name: "episode.MOV",
      type: "video/quicktime",
      expected: "video/quicktime",
      ext: "mov",
    },
    {
      name: "episode.m4a",
      type: "audio/mp4",
      expected: "audio/mp4",
      ext: "m4a",
    },
    {
      name: "episode.mp3",
      type: "audio/mpeg",
      expected: "audio/mpeg",
      ext: "mp3",
    },
    {
      name: "episode.wav",
      type: "audio/wav",
      expected: "audio/wav",
      ext: "wav",
    },
  ];

  for (const item of cases) {
    const result = validateUploadCandidate({
      name: item.name,
      size: 1024,
      contentType: item.type,
    });
    assert.equal(result.contentType, item.expected, item.name);
    assert.equal(result.extension, item.ext, item.name);
  }
});

test("an empty or generic browser type is inferred from the extension", () => {
  for (const contentType of ["", "application/octet-stream"]) {
    assert.equal(
      validateUploadCandidate({
        name: "episode.mp4",
        size: 10,
        contentType,
      }).contentType,
      "video/mp4",
      contentType === "" ? "empty type" : "octet-stream",
    );
  }
});

test("provider aliases and parameters normalise to one type", () => {
  assert.equal(
    validateUploadCandidate({
      name: "episode.wav",
      size: 10,
      contentType: "audio/x-wav",
    }).contentType,
    "audio/wav",
  );
  assert.equal(
    validateUploadCandidate({
      name: "episode.mp4",
      size: 10,
      contentType: "video/mp4; codecs=avc1",
    }).contentType,
    "video/mp4",
  );
});

test("a file without an extension is accepted when the type is known", () => {
  const result = validateUploadCandidate({
    name: "recording",
    size: 10,
    contentType: "audio/mpeg",
  });
  assert.equal(result.extension, "");
  assert.equal(result.contentType, "audio/mpeg");
});

test("an empty name is refused", () => {
  assert.equal(
    validationCode(() =>
      validateUploadCandidate({
        name: "   ",
        size: 10,
        contentType: "video/mp4",
      }),
    ),
    "EMPTY_NAME",
  );
  assert.equal(
    validationCode(() =>
      validateUploadCandidate({
        name: `${"a".repeat(256)}.mp4`,
        size: 10,
        contentType: "video/mp4",
      }),
    ),
    "EMPTY_NAME",
  );
});

test("empty, negative, fractional and non-finite sizes are refused", () => {
  for (const size of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      validationCode(() =>
        validateUploadCandidate({
          name: "episode.mp4",
          size,
          contentType: "video/mp4",
        }),
      ),
      "EMPTY_FILE",
      String(size),
    );
  }
});

test("the size limit is inclusive and a byte over is refused", () => {
  assert.doesNotThrow(() =>
    validateUploadCandidate({
      name: "episode.mp4",
      size: MAX_UPLOAD_BYTES,
      contentType: "video/mp4",
    }),
  );
  assert.equal(
    validationCode(() =>
      validateUploadCandidate({
        name: "episode.mp4",
        size: MAX_UPLOAD_BYTES + 1,
        contentType: "video/mp4",
      }),
    ),
    "TOO_LARGE",
  );
});

test("an unknown type with no usable extension is refused", () => {
  assert.equal(
    validationCode(() =>
      validateUploadCandidate({
        name: "episode.xyz",
        size: 10,
        contentType: "",
      }),
    ),
    "UNSUPPORTED_TYPE",
  );
  assert.equal(
    validationCode(() =>
      validateUploadCandidate({
        name: "notes.txt",
        size: 10,
        contentType: "text/plain",
      }),
    ),
    "UNSUPPORTED_TYPE",
  );
});

test("content type membership uses the same normalisation as validation", () => {
  assert.equal(isUploadContentType("video/mp4"), true);
  assert.equal(isUploadContentType("audio/x-wav"), true);
  assert.equal(isUploadContentType("text/plain"), false);
});

test("rights must be confirmed explicitly", () => {
  assert.throws(
    () => assertRightsConfirmed(false),
    (error: unknown) =>
      error instanceof UploadValidationError &&
      error.code === "RIGHTS_REQUIRED",
  );
  assert.doesNotThrow(() => assertRightsConfirmed(true));
});

/* ----------------------------------------------------------- verification */

test("a matching HEAD result is accepted", () => {
  assert.doesNotThrow(() =>
    verifyUploadedObject(
      { size: 1_000, contentType: "video/mp4" },
      { bytes: 1_000, contentType: "video/mp4" },
    ),
  );
});

test("a missing object is not an upload", () => {
  assert.equal(
    verificationCode(() =>
      verifyUploadedObject({ size: 1_000, contentType: "video/mp4" }, null),
    ),
    "NOT_UPLOADED",
  );
});

test("an empty object is refused", () => {
  assert.equal(
    verificationCode(() =>
      verifyUploadedObject(
        { size: 1_000, contentType: "video/mp4" },
        { bytes: 0, contentType: "video/mp4" },
      ),
    ),
    "EMPTY_OBJECT",
  );
});

test("a byte-count mismatch is refused, in either direction", () => {
  for (const bytes of [999, 1_001]) {
    assert.equal(
      verificationCode(() =>
        verifyUploadedObject(
          { size: 1_000, contentType: "video/mp4" },
          { bytes, contentType: "video/mp4" },
        ),
      ),
      "SIZE_MISMATCH",
      String(bytes),
    );
  }
});

test("a stored type that disagrees with the signed type is refused", () => {
  assert.equal(
    verificationCode(() =>
      verifyUploadedObject(
        { size: 1_000, contentType: "video/mp4" },
        { bytes: 1_000, contentType: "audio/mpeg" },
      ),
    ),
    "TYPE_MISMATCH",
  );
});

test("provider aliases and opaque types do not cause false mismatches", () => {
  assert.doesNotThrow(() =>
    verifyUploadedObject(
      { size: 1_000, contentType: "audio/wav" },
      { bytes: 1_000, contentType: "audio/x-wav" },
    ),
  );
  assert.doesNotThrow(() =>
    verifyUploadedObject(
      { size: 1_000, contentType: "video/mp4" },
      { bytes: 1_000, contentType: "application/octet-stream" },
    ),
  );
  assert.doesNotThrow(() =>
    verifyUploadedObject(
      { size: 1_000, contentType: "video/mp4" },
      { bytes: 1_000 },
    ),
  );
});

test("an unknown expected type skips only the type check, never the size check", () => {
  assert.doesNotThrow(() =>
    verifyUploadedObject(
      { size: 1_000, contentType: "" },
      { bytes: 1_000, contentType: "video/mp4" },
    ),
  );
  assert.equal(
    verificationCode(() =>
      verifyUploadedObject(
        { size: 1_000, contentType: "" },
        { bytes: 1_001, contentType: "video/mp4" },
      ),
    ),
    "SIZE_MISMATCH",
  );
});

/* -------------------------------------------------------------------- utils */

test("byte sizes render compactly", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1_023), "1023 B");
  assert.equal(formatBytes(1_024), "1.0 KB");
  assert.equal(formatBytes(500 * 1024 * 1024), "500 MB");
  assert.equal(formatBytes(-1), "—");
  assert.equal(formatBytes(Number.NaN), "—");
});

test("only a CREATED or READY upload can be confirmed again", async () => {
  const { canConfirmUploadStatus } = await import(
    "../../src/lib/sources/upload-intake.ts"
  );
  assert.equal(canConfirmUploadStatus("CREATED"), true);
  assert.equal(canConfirmUploadStatus("READY"), true);
  for (const status of [
    "SCANNING",
    "PAUSED_QUOTA",
    "PAUSED_APPROVAL",
    "REVIEW",
    "RENDERING",
    "DONE",
    "FAILED",
  ]) {
    assert.equal(canConfirmUploadStatus(status), false, status);
  }
});
