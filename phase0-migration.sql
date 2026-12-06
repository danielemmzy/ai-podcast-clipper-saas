-- Phase 0 schema migration (GENERATED OFFLINE, NOT APPLIED).
-- Generated with: prisma migrate diff --from-schema-datamodel <pre-Phase-0 copy> --to-schema-datamodel prisma/schema.prisma --script
-- No database was contacted. Review before applying.
-- Additive only: 10 new tables, 8 new enums, and a nullable Clip.candidateId.
-- CreateEnum
CREATE TYPE "SourceKind" AS ENUM ('UPLOAD', 'YOUTUBE', 'TWITCH');

-- CreateEnum
CREATE TYPE "StorageMode" AS ENUM ('PERSISTED_UPLOAD', 'EPHEMERAL_URL');

-- CreateEnum
CREATE TYPE "SourceStatus" AS ENUM ('CREATED', 'PROBING', 'READY', 'SCANNING', 'PAUSED_QUOTA', 'PAUSED_APPROVAL', 'REVIEW', 'RENDERING', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "SectionStatus" AS ENUM ('PENDING', 'SCANNING', 'CANDIDATES', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "ChunkStatus" AS ENUM ('PENDING', 'FETCHING', 'TRANSCRIBING', 'ANALYSING', 'CANDIDATES', 'COMPLETED', 'FAILED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "CandidateStatus" AS ENUM ('PROPOSED', 'APPROVED', 'REJECTED', 'RENDERED', 'RENDER_FAILED');

-- CreateEnum
CREATE TYPE "RenderStatus" AS ENUM ('QUEUED', 'RENDERING', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "ApprovalKind" AS ENUM ('MODAL_SECTION', 'GEMINI_SECTION', 'EVAL_RUN');

-- AlterTable
ALTER TABLE "Clip" ADD COLUMN     "candidateId" TEXT;

-- CreateTable
CREATE TABLE "Source" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "SourceKind" NOT NULL,
    "storageMode" "StorageMode" NOT NULL,
    "status" "SourceStatus" NOT NULL DEFAULT 'CREATED',
    "url" TEXT,
    "providerId" TEXT,
    "title" TEXT,
    "channel" TEXT,
    "thumbnailUrl" TEXT,
    "durationSec" INTEGER,
    "width" INTEGER,
    "height" INTEGER,
    "fps" DOUBLE PRECISION,
    "sizeBytes" BIGINT,
    "language" TEXT,
    "brief" TEXT,
    "category" TEXT,
    "targetClips" INTEGER NOT NULL DEFAULT 5,
    "minClipSec" INTEGER NOT NULL DEFAULT 20,
    "maxClipSec" INTEGER NOT NULL DEFAULT 45,
    "aspect" TEXT NOT NULL DEFAULT '9:16',
    "sectionSec" INTEGER NOT NULL DEFAULT 7200,
    "chunkSec" INTEGER NOT NULL DEFAULT 600,
    "overlapSec" INTEGER NOT NULL DEFAULT 30,
    "maxPerChunk" INTEGER NOT NULL DEFAULT 3,
    "maxCandidates" INTEGER NOT NULL DEFAULT 40,
    "costCapUsd" DECIMAL(10,4) NOT NULL DEFAULT 0.10,
    "spentUsd" DECIMAL(10,4) NOT NULL DEFAULT 0,
    "rightsConfirmedAt" TIMESTAMP(3),
    "sourceDeletedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Source_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Section" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "index" INTEGER NOT NULL,
    "startSec" INTEGER NOT NULL,
    "endSec" INTEGER NOT NULL,
    "status" "SectionStatus" NOT NULL DEFAULT 'PENDING',
    "candidateCount" INTEGER NOT NULL DEFAULT 0,
    "scannedAt" TIMESTAMP(3),
    "lastError" TEXT,

    CONSTRAINT "Section_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Chunk" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "sectionId" TEXT NOT NULL,
    "index" INTEGER NOT NULL,
    "startSec" INTEGER NOT NULL,
    "endSec" INTEGER NOT NULL,
    "status" "ChunkStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "runId" TEXT,
    "lastError" TEXT,
    "audioKey" TEXT,
    "audioDurationSec" DOUBLE PRECISION,
    "audioBytes" INTEGER,
    "transcriptKey" TEXT,
    "transcriptHash" TEXT,
    "wordCount" INTEGER,
    "observationsKey" TEXT,
    "sceneCount" INTEGER,
    "rmsPeak" DOUBLE PRECISION,
    "startedAt" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "draftedAt" TIMESTAMP(3),
    "draftError" TEXT,

    CONSTRAINT "Chunk_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Candidate" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "chunkId" TEXT NOT NULL,
    "startSec" DOUBLE PRECISION NOT NULL,
    "endSec" DOUBLE PRECISION NOT NULL,
    "hook" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "score" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "scores" JSONB NOT NULL,
    "evidence" JSONB NOT NULL,
    "status" "CandidateStatus" NOT NULL DEFAULT 'PROPOSED',
    "rank" INTEGER,
    "dedupeGroup" TEXT,
    "mergedIntoId" TEXT,
    "userStartSec" DOUBLE PRECISION,
    "userEndSec" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Candidate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Feedback" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "fromStart" DOUBLE PRECISION,
    "fromEnd" DOUBLE PRECISION,
    "toStart" DOUBLE PRECISION,
    "toEnd" DOUBLE PRECISION,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Feedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RenderJob" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "status" "RenderStatus" NOT NULL DEFAULT 'QUEUED',
    "outputKey" TEXT,
    "durationSec" DOUBLE PRECISION,
    "width" INTEGER,
    "height" INTEGER,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "RenderJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Approval" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "sectionId" TEXT,
    "kind" "ApprovalKind" NOT NULL,
    "operation" TEXT NOT NULL,
    "estimatedCostUsd" DECIMAL(10,4) NOT NULL,
    "estimatedRuntimeSec" INTEGER NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "approvedBy" TEXT,
    "consumedAt" TIMESTAMP(3),
    "note" TEXT,

    CONSTRAINT "Approval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuotaLedger" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "requests" INTEGER NOT NULL DEFAULT 0,
    "tokensIn" BIGINT NOT NULL DEFAULT 0,
    "tokensOut" BIGINT NOT NULL DEFAULT 0,
    "gpuSeconds" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "usdSpent" DECIMAL(10,4) NOT NULL DEFAULT 0,

    CONSTRAINT "QuotaLedger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Artifact" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "chunkId" TEXT,
    "kind" TEXT NOT NULL,
    "s3Key" TEXT NOT NULL,
    "bytes" BIGINT NOT NULL,
    "sha256" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Artifact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditEvent" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "detail" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Source_userId_status_idx" ON "Source"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Source_userId_kind_providerId_key" ON "Source"("userId", "kind", "providerId");

-- CreateIndex
CREATE UNIQUE INDEX "Section_sourceId_index_key" ON "Section"("sourceId", "index");

-- CreateIndex
CREATE INDEX "Chunk_status_startedAt_idx" ON "Chunk"("status", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Chunk_sourceId_index_key" ON "Chunk"("sourceId", "index");

-- CreateIndex
CREATE INDEX "Candidate_sourceId_status_score_idx" ON "Candidate"("sourceId", "status", "score");

-- CreateIndex
CREATE INDEX "RenderJob_status_idx" ON "RenderJob"("status");

-- CreateIndex
CREATE INDEX "Approval_sourceId_kind_consumedAt_idx" ON "Approval"("sourceId", "kind", "consumedAt");

-- CreateIndex
CREATE UNIQUE INDEX "QuotaLedger_provider_periodStart_key" ON "QuotaLedger"("provider", "periodStart");

-- CreateIndex
CREATE INDEX "Artifact_sourceId_kind_idx" ON "Artifact"("sourceId", "kind");

-- CreateIndex
CREATE INDEX "Clip_candidateId_idx" ON "Clip"("candidateId");

-- AddForeignKey
ALTER TABLE "Clip" ADD CONSTRAINT "Clip_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "Candidate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Source" ADD CONSTRAINT "Source_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Section" ADD CONSTRAINT "Section_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "Source"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Chunk" ADD CONSTRAINT "Chunk_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "Source"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Chunk" ADD CONSTRAINT "Chunk_sectionId_fkey" FOREIGN KEY ("sectionId") REFERENCES "Section"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Candidate" ADD CONSTRAINT "Candidate_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "Source"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Candidate" ADD CONSTRAINT "Candidate_chunkId_fkey" FOREIGN KEY ("chunkId") REFERENCES "Chunk"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Feedback" ADD CONSTRAINT "Feedback_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "Candidate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RenderJob" ADD CONSTRAINT "RenderJob_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "Candidate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Approval" ADD CONSTRAINT "Approval_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "Source"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Approval" ADD CONSTRAINT "Approval_sectionId_fkey" FOREIGN KEY ("sectionId") REFERENCES "Section"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Artifact" ADD CONSTRAINT "Artifact_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "Source"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditEvent" ADD CONSTRAINT "AuditEvent_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "Source"("id") ON DELETE SET NULL ON UPDATE CASCADE;


