-- AlterTable
ALTER TABLE "IndexerCursor"
ADD COLUMN "batchSize" INTEGER,
ADD COLUMN "lastSuccessfulRun" TIMESTAMP(3);
