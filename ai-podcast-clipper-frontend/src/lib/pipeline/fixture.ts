/**
 * The first evidence fixture: one 60-second window of one verified object.
 *
 * Everything here is a decision, not an action: which object may be copied,
 * whether an existing destination is the fixture or a stranger, whether the
 * owner and the chunk window are valid. The impure half lives in
 * `~/server/fixture-service`, so the rules can be tested without B2 or Neon.
 *
 * The fixture is deliberately boring. It has fixed ids so a rerun finds its own
 * rows instead of making new ones, and one chunk so the first GPU run has a
 * single, inspectable unit of work.
 */

import { sourceOriginalKey } from "../sources/upload.ts";

export const FIXTURE_SOURCE_ID = "source-first60";
export const FIXTURE_SECTION_ID = "section-first60";
export const FIXTURE_CHUNK_ID = "chunk-first60";
export const FIXTURE_OWNER_ID = "cmwkqe5h60000vng8c6le82un";

/** The existing, already-uploaded object the fixture is derived from. */
export const FIXTURE_SOURCE_KEY =
  "39f65115-6dc0-4629-a0d5-109599f6dfa2/original.mp4";

/** Where the worker will read it from. Derived, never hand-written. */
export const FIXTURE_DESTINATION_KEY = sourceOriginalKey(FIXTURE_SOURCE_ID);

export const FIXTURE_WINDOW = { startSec: 0, endSec: 60 } as const;

export const FIXTURE_EXPECTED = {
  sizeBytes: 7_552_931,
  contentType: "video/mp4",
  etag: "7cad2e33b4fd145a9c927d9409b228a7",
  durationSec: 100.014667,
  title: "FaZe Twitch excerpt 05:00-07:00 (640x360, 100s).mp4",
} as const;

/** One object as B2 describes it. `exists: false` is a fact, not an error. */
export interface ObjectHead {
  exists: boolean;
  sizeBytes?: number;
  contentType?: string;
  etag?: string;
}

export type CopyDecision =
  | { action: "copy"; reason: string }
  | { action: "reuse"; reason: string }
  | { action: "refuse"; reason: string };

function normaliseEtag(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.replace(/^W\//, "").replace(/"/g, "").trim().toLowerCase();
}

/**
 * Decide what to do about the destination key.
 *
 * A copy is only ever made from the expected source into a key that is either
 * absent or already the same object. "Same" means the size matches and, when
 * both ETags are known, so does the ETag — a same-size stranger is still a
 * stranger. Nothing is ever overwritten.
 */
export function planObjectCopy(
  source: ObjectHead,
  destination: ObjectHead,
): CopyDecision {
  if (!source.exists) {
    return {
      action: "refuse",
      reason: `the source object ${FIXTURE_SOURCE_KEY} does not exist`,
    };
  }
  if (source.sizeBytes !== FIXTURE_EXPECTED.sizeBytes) {
    return {
      action: "refuse",
      reason:
        `the source object is ${String(source.sizeBytes)} bytes, not the ` +
        `${FIXTURE_EXPECTED.sizeBytes} the fixture was measured from`,
    };
  }

  if (!destination.exists) {
    return {
      action: "copy",
      reason: `${FIXTURE_DESTINATION_KEY} is absent; a server-side copy is safe`,
    };
  }

  if (destination.sizeBytes !== FIXTURE_EXPECTED.sizeBytes) {
    return {
      action: "refuse",
      reason:
        `${FIXTURE_DESTINATION_KEY} already exists with ${String(destination.sizeBytes)} ` +
        "bytes, which is not this fixture. Refusing to overwrite an unrelated object.",
    };
  }

  const sourceEtag = normaliseEtag(source.etag);
  const destinationEtag = normaliseEtag(destination.etag);
  if (
    sourceEtag !== undefined &&
    destinationEtag !== undefined &&
    sourceEtag !== destinationEtag
  ) {
    return {
      action: "refuse",
      reason:
        `${FIXTURE_DESTINATION_KEY} exists with the right size but a different ` +
        "ETag, so it is not this fixture. Refusing to overwrite it.",
    };
  }

  return {
    action: "reuse",
    reason: `${FIXTURE_DESTINATION_KEY} is already the expected object`,
  };
}

/** Problems with a destination the copy produced, or with the fixture object. */
export function verifyObject(head: ObjectHead, label: string): string[] {
  const problems: string[] = [];
  if (!head.exists) {
    problems.push(`${label} does not exist`);
    return problems;
  }
  if (head.sizeBytes !== FIXTURE_EXPECTED.sizeBytes) {
    problems.push(
      `${label} is ${String(head.sizeBytes)} bytes, expected ${FIXTURE_EXPECTED.sizeBytes}`,
    );
  }
  if (
    head.contentType !== undefined &&
    head.contentType !== FIXTURE_EXPECTED.contentType
  ) {
    problems.push(
      `${label} has content type ${head.contentType}, expected ${FIXTURE_EXPECTED.contentType}`,
    );
  }
  return problems;
}

export interface FixturePlanInput {
  ownerExists: boolean;
  /** Verified source duration in seconds. */
  sourceDurationSec: number | null;
  startSec: number;
  endSec: number;
}

export interface FixtureSourceRow {
  id: string;
  userId: string;
  kind: "UPLOAD";
  storageMode: "PERSISTED_UPLOAD";
  status: "READY";
  title: string;
  durationSec: number;
  sizeBytes: bigint;
}

export interface FixtureSectionRow {
  id: string;
  sourceId: string;
  index: number;
  startSec: number;
  endSec: number;
  status: "PENDING";
  candidateCount: number;
}

export interface FixtureChunkRow {
  id: string;
  sourceId: string;
  sectionId: string;
  index: number;
  startSec: number;
  endSec: number;
  status: "PENDING";
  attempts: number;
}

export interface FixtureRows {
  source: FixtureSourceRow;
  section: FixtureSectionRow;
  chunk: FixtureChunkRow;
}

export type FixturePlanCode =
  | "MISSING_OWNER"
  | "SOURCE_DURATION_UNKNOWN"
  | "INVALID_RANGE";

export type FixturePlan =
  | { ok: true; rows: FixtureRows }
  | { ok: false; code: FixturePlanCode; message: string };

/**
 * Build the three rows, or explain why they cannot exist.
 *
 * The range has to be inside the source and at least one second long. It is
 * deliberately not clamped: a fixture whose chunk reaches past the media would
 * fail on the GPU, after the money was spent.
 */
export function planFixtureRows(input: FixturePlanInput): FixturePlan {
  if (!input.ownerExists) {
    return {
      ok: false,
      code: "MISSING_OWNER",
      message: `owner ${FIXTURE_OWNER_ID} does not exist, so a Source cannot be owned`,
    };
  }
  const { startSec, endSec } = input;
  if (
    !Number.isInteger(startSec) ||
    !Number.isInteger(endSec) ||
    startSec < 0 ||
    endSec <= startSec
  ) {
    return {
      ok: false,
      code: "INVALID_RANGE",
      message: `chunk range ${String(startSec)}-${String(endSec)} is not a positive whole-second window`,
    };
  }
  if (input.sourceDurationSec === null) {
    return {
      ok: false,
      code: "SOURCE_DURATION_UNKNOWN",
      message:
        "the source has no verified duration, so the chunk range cannot be proven",
    };
  }
  // A hundredth of a second of slack absorbs the ffprobe rounding.
  if (endSec > input.sourceDurationSec + 0.01) {
    return {
      ok: false,
      code: "INVALID_RANGE",
      message:
        `chunk range ends at ${endSec} s but the source is only ` +
        `${input.sourceDurationSec} s long`,
    };
  }

  const durationSec = Math.max(1, Math.round(input.sourceDurationSec));
  return {
    ok: true,
    rows: {
      source: {
        id: FIXTURE_SOURCE_ID,
        userId: FIXTURE_OWNER_ID,
        kind: "UPLOAD",
        storageMode: "PERSISTED_UPLOAD",
        status: "READY",
        title: FIXTURE_EXPECTED.title,
        durationSec,
        sizeBytes: BigInt(FIXTURE_EXPECTED.sizeBytes),
      },
      section: {
        id: FIXTURE_SECTION_ID,
        sourceId: FIXTURE_SOURCE_ID,
        index: 0,
        startSec,
        endSec,
        status: "PENDING",
        candidateCount: 0,
      },
      chunk: {
        id: FIXTURE_CHUNK_ID,
        sourceId: FIXTURE_SOURCE_ID,
        sectionId: FIXTURE_SECTION_ID,
        index: 0,
        startSec,
        endSec,
        status: "PENDING",
        attempts: 0,
      },
    },
  };
}

export interface FixtureSnapshot {
  source: {
    id: string;
    userId: string;
    kind: string;
    status: string;
    durationSec: number | null;
    sizeBytes: bigint | null;
    deletedAt: number | null;
  } | null;
  section: {
    id: string;
    sourceId: string;
    index: number;
    startSec: number;
    endSec: number;
  } | null;
  chunk: {
    id: string;
    sourceId: string;
    sectionId: string;
    index: number;
    startSec: number;
    endSec: number;
    status: string;
    attempts: number;
    transcriptKey: string | null;
    audioKey: string | null;
  } | null;
}

/**
 * Prove the stored fixture is what the dry-run expects: same ids, same owner,
 * the chunk inside its section, and no invented processing results.
 */
export function verifyFixture(snapshot: FixtureSnapshot): string[] {
  const problems: string[] = [];
  const { source, section, chunk } = snapshot;

  if (source === null) {
    problems.push(`source ${FIXTURE_SOURCE_ID} is missing`);
  } else {
    if (source.userId !== FIXTURE_OWNER_ID) {
      problems.push(
        `source owner is ${source.userId}, expected ${FIXTURE_OWNER_ID}`,
      );
    }
    if (source.kind !== "UPLOAD")
      problems.push(`source kind is ${source.kind}`);
    if (source.status !== "READY")
      problems.push(`source status is ${source.status}`);
    if (source.durationSec === null || source.durationSec <= 0) {
      problems.push("source has no duration");
    }
    if (source.sizeBytes !== BigInt(FIXTURE_EXPECTED.sizeBytes)) {
      problems.push(
        `source sizeBytes is ${String(source.sizeBytes)}, expected ${FIXTURE_EXPECTED.sizeBytes}`,
      );
    }
    if (source.deletedAt !== null) {
      problems.push("source is marked deleted");
    }
  }

  if (section === null) {
    problems.push(`section ${FIXTURE_SECTION_ID} is missing`);
  } else {
    if (section.sourceId !== FIXTURE_SOURCE_ID) {
      problems.push(`section belongs to ${section.sourceId}`);
    }
    if (
      section.startSec !== FIXTURE_WINDOW.startSec ||
      section.endSec !== FIXTURE_WINDOW.endSec
    ) {
      problems.push(
        `section range is ${section.startSec}-${section.endSec}, expected ` +
          `${FIXTURE_WINDOW.startSec}-${FIXTURE_WINDOW.endSec}`,
      );
    }
  }

  if (chunk === null) {
    problems.push(`chunk ${FIXTURE_CHUNK_ID} is missing`);
  } else {
    if (chunk.sourceId !== FIXTURE_SOURCE_ID) {
      problems.push(`chunk belongs to source ${chunk.sourceId}`);
    }
    if (chunk.sectionId !== FIXTURE_SECTION_ID) {
      problems.push(`chunk belongs to section ${chunk.sectionId}`);
    }
    if (
      chunk.startSec !== FIXTURE_WINDOW.startSec ||
      chunk.endSec !== FIXTURE_WINDOW.endSec
    ) {
      problems.push(
        `chunk range is ${chunk.startSec}-${chunk.endSec}, expected ` +
          `${FIXTURE_WINDOW.startSec}-${FIXTURE_WINDOW.endSec}`,
      );
    }
    if (chunk.status !== "PENDING") {
      problems.push(`chunk status is ${chunk.status}, expected PENDING`);
    }
    if (chunk.attempts !== 0) {
      problems.push(`chunk attempts is ${chunk.attempts}, expected 0`);
    }
    if (chunk.audioKey !== null || chunk.transcriptKey !== null) {
      problems.push("chunk already carries processing artefacts");
    }
    if (
      section !== null &&
      (chunk.endSec > section.endSec || chunk.startSec < section.startSec)
    ) {
      problems.push("chunk window is outside its section");
    }
  }

  return problems;
}
