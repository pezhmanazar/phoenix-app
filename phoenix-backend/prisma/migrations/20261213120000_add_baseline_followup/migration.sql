-- CreateEnum
CREATE TYPE "public"."BaselineFollowupDecision" AS ENUM ('continue_path', 'repeat_from_day_7', 'repeat_from_day_1');

-- AlterTable
ALTER TABLE "public"."PelekanTaskProgress" ADD COLUMN     "protectedXp" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "public"."BaselineFollowupSession" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "wave" INTEGER NOT NULL,
    "status" "public"."AssessmentSessionStatus" NOT NULL DEFAULT 'in_progress',
    "scoringVersion" INTEGER NOT NULL DEFAULT 1,
    "currentIndex" INTEGER NOT NULL DEFAULT 0,
    "totalItems" INTEGER NOT NULL DEFAULT 0,
    "answersJson" JSONB,
    "initialDurationOptionIndex" INTEGER NOT NULL,
    "initialScore" INTEGER NOT NULL,
    "comparisonWave" INTEGER NOT NULL,
    "comparisonScore" INTEGER NOT NULL,
    "totalScore" INTEGER,
    "level" TEXT,
    "delta" INTEGER,
    "overallDelta" INTEGER,
    "scenarioCode" TEXT,
    "recommendation" "public"."BaselineFollowupDecision",
    "resultJson" JSONB,
    "decision" "public"."BaselineFollowupDecision",
    "decisionAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "resultSeenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BaselineFollowupSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."SookhtanRepeatEvent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "followupSessionId" TEXT NOT NULL,
    "fromDay" INTEGER NOT NULL,
    "toDay" INTEGER NOT NULL DEFAULT 14,
    "affectedDayIds" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "SookhtanRepeatEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BaselineFollowupSession_userId_status_idx" ON "public"."BaselineFollowupSession"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "BaselineFollowupSession_userId_wave_key" ON "public"."BaselineFollowupSession"("userId", "wave");

-- CreateIndex
CREATE UNIQUE INDEX "SookhtanRepeatEvent_followupSessionId_key" ON "public"."SookhtanRepeatEvent"("followupSessionId");

-- CreateIndex
CREATE INDEX "SookhtanRepeatEvent_userId_createdAt_idx" ON "public"."SookhtanRepeatEvent"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "public"."BaselineFollowupSession" ADD CONSTRAINT "BaselineFollowupSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."SookhtanRepeatEvent" ADD CONSTRAINT "SookhtanRepeatEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."SookhtanRepeatEvent" ADD CONSTRAINT "SookhtanRepeatEvent_followupSessionId_fkey" FOREIGN KEY ("followupSessionId") REFERENCES "public"."BaselineFollowupSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

