-- AlterTable
ALTER TABLE "Offer" ADD COLUMN "startsAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateIndex
CREATE INDEX CONCURRENTLY "Offer_status_startsAt_validUntil_idx" ON "Offer"("status", "startsAt", "validUntil");
