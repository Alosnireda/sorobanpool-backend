-- AlterTable: ledger of the last projected rep_upd event, so replays and out-of-order events never roll a tier back (#262).
ALTER TABLE "ReputationTier" ADD COLUMN     "lastEventLedger" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ReputationTier" ADD COLUMN     "updatedAt" TIMESTAMP(3);
