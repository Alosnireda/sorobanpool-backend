-- AlterTable
ALTER TABLE "Evidence" ADD COLUMN     "declaredSize" INTEGER;

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "templateVersion" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "EvidenceAccessLog" (
    "id" TEXT NOT NULL,
    "arbiterId" TEXT NOT NULL,
    "evidenceId" TEXT NOT NULL,
    "disputeId" BIGINT,
    "accessedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EvidenceAccessLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EvidenceAccessLog_evidenceId_accessedAt_idx" ON "EvidenceAccessLog"("evidenceId", "accessedAt");

-- CreateIndex
CREATE INDEX "EvidenceAccessLog_disputeId_accessedAt_idx" ON "EvidenceAccessLog"("disputeId", "accessedAt");

-- CreateIndex
CREATE INDEX "EvidenceAccessLog_arbiterId_accessedAt_idx" ON "EvidenceAccessLog"("arbiterId", "accessedAt");
