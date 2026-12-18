/**
 * Seed a disposable local database for authenticated browser QA.
 *
 * Refuses any database host that is not localhost/loopback. The password comes
 * from QA_PASSWORD and is never printed. Use together with
 * scripts/browser-auth-qa.mjs and a local dev server.
 */
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const parsed = new URL(url);
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
if (!LOCAL_HOSTS.has(parsed.hostname)) {
  throw new Error(
    `Refusing to seed non-local database host ${parsed.hostname}; this script is for disposable local QA only.`,
  );
}

const email = process.env.QA_EMAIL ?? "qa-operator@example.test";
const password = process.env.QA_PASSWORD;
if (!password || password.length < 8) {
  throw new Error("QA_PASSWORD (at least 8 characters) is required");
}

const db = new PrismaClient({
  datasources: { db: { url } },
});

try {
  await db.user.deleteMany({ where: { email } });
  const hash = await bcrypt.hash(password, 10);
  const user = await db.user.create({
    data: { email, password: hash, credits: 10, name: "QA Operator" },
  });
  const source = await db.source.create({
    data: {
      id: "qa-source-1",
      userId: user.id,
      kind: "UPLOAD",
      storageMode: "PERSISTED_UPLOAD",
      status: "REVIEW",
      title: "QA Seeded Source",
      durationSec: 1800,
      rightsConfirmedAt: new Date(),
    },
  });
  const section = await db.section.create({
    data: {
      id: "qa-section-1",
      sourceId: source.id,
      index: 0,
      startSec: 0,
      endSec: 1800,
      status: "CANDIDATES",
      candidateCount: 3,
    },
  });
  await db.chunk.create({
    data: {
      id: "qa-chunk-1",
      sourceId: source.id,
      sectionId: section.id,
      index: 0,
      startSec: 0,
      endSec: 600,
      status: "COMPLETED",
      attempts: 1,
      audioKey: "qa/audio.wav",
      transcriptKey: "qa/words.json",
      transcriptHash: "qa-hash",
      wordCount: 200,
      startedAt: new Date("2026-12-15T10:00:00.000Z"),
      verifiedAt: new Date("2026-12-15T10:02:00.000Z"),
      completedAt: new Date("2026-12-15T10:02:00.000Z"),
      draftedAt: new Date("2026-12-15T10:03:00.000Z"),
    },
  });
  await db.chunk.create({
    data: {
      id: "qa-chunk-2",
      sourceId: source.id,
      sectionId: section.id,
      index: 1,
      startSec: 600,
      endSec: 1200,
      status: "FAILED",
      attempts: 1,
      startedAt: new Date("2026-12-15T10:05:00.000Z"),
      lastError: "QA simulated chunk failure",
    },
  });
  await db.chunk.create({
    data: {
      id: "qa-chunk-3",
      sourceId: source.id,
      sectionId: section.id,
      index: 2,
      startSec: 1200,
      endSec: 1800,
      status: "FAILED",
      attempts: 4,
      startedAt: new Date("2026-12-15T10:10:00.000Z"),
      lastError: "QA exhausted chunk failure",
    },
  });
  const base = {
    sourceId: source.id,
    chunkId: "qa-chunk-1",
    startSec: 10,
    endSec: 40,
    hook: "A QA hook",
    description: "A seeded description for browser QA.",
    category: "story",
    score: 0.9,
    scores: { transcript: 0.7 },
    evidence: { transcript: "qa evidence" },
  };
  await db.candidate.create({
    data: {
      ...base,
      id: "qa-candidate-1",
      rank: 1,
      title: "QA Candidate One",
      status: "PROPOSED",
    },
  });
  await db.candidate.create({
    data: {
      ...base,
      id: "qa-candidate-2",
      rank: 2,
      title: "QA Candidate Two",
      status: "APPROVED",
      startSec: 60,
      endSec: 90,
    },
  });
  await db.candidate.create({
    data: {
      ...base,
      id: "qa-candidate-3",
      rank: 3,
      title: "QA Finished Candidate",
      status: "RENDERED",
      startSec: 120,
      endSec: 150,
    },
  });
  await db.candidate.create({
    data: {
      ...base,
      id: "qa-candidate-4",
      rank: 4,
      title: "QA Failed Render Candidate",
      status: "RENDER_FAILED",
      startSec: 180,
      endSec: 210,
    },
  });
  await db.candidate.create({
    data: {
      ...base,
      id: "qa-candidate-5",
      rank: 5,
      title: "QA Queued Render Candidate",
      status: "APPROVED",
      startSec: 240,
      endSec: 270,
    },
  });
  await db.renderJob.create({
    data: {
      id: "qa-render-job-1",
      candidateId: "qa-candidate-3",
      status: "DONE",
      outputKey: "qa/clip.mp4",
      durationSec: 30,
      width: 1080,
      height: 1920,
      attempts: 1,
      completedAt: new Date(),
    },
  });
  await db.renderJob.create({
    data: {
      id: "qa-render-job-2",
      candidateId: "qa-candidate-4",
      status: "FAILED",
      durationSec: 30,
      width: 1080,
      height: 1920,
      attempts: 1,
      error: "QA simulated render failure",
      completedAt: new Date(),
    },
  });
  await db.renderJob.create({
    data: {
      id: "qa-render-job-3",
      candidateId: "qa-candidate-5",
      status: "QUEUED",
      durationSec: 30,
      width: 1080,
      height: 1920,
      attempts: 0,
    },
  });
  console.log(
    JSON.stringify({ seededEmail: email, sourceId: source.id }),
  );
} finally {
  await db.$disconnect();
}
