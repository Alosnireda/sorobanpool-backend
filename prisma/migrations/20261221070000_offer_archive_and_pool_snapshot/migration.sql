-- Issue #241: offer archival (ARCHIVED status + archivedAt).
-- Issue #242: snapshot of the offer's commercial terms captured onto a pool at creation.
ALTER TYPE "OfferStatus" ADD VALUE 'ARCHIVED';

ALTER TABLE "Offer" ADD COLUMN "archivedAt" TIMESTAMP(3);

ALTER TABLE "Pool" ADD COLUMN "tiersNgn" JSON;
ALTER TABLE "Pool" ADD COLUMN "tiersUsdc" JSON;
ALTER TABLE "Pool" ADD COLUMN "moq" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Pool" ADD COLUMN "maxUnits" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Pool" ADD COLUMN "maxPerMember" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Pool" ADD COLUMN "leadTimeHours" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Pool" ADD COLUMN "deliveryTerms" JSON;
ALTER TABLE "Pool" ADD COLUMN "offerRevisionId" TEXT;
