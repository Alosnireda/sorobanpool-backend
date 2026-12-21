-- AlterTable
ALTER TABLE "Passkey" ADD COLUMN     "onChainLedger" INTEGER,
ADD COLUMN     "onChainRemovedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "WalletSigner" (
    "walletAddress" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL,
    "addedLedger" INTEGER,
    "removedLedger" INTEGER,
    "lastEventLedger" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WalletSigner_pkey" PRIMARY KEY ("walletAddress","credentialId")
);

-- CreateTable
CREATE TABLE "WalletSignerMismatch" (
    "id" TEXT NOT NULL,
    "walletAddress" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "WalletSignerMismatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WalletSigner_credentialId_idx" ON "WalletSigner"("credentialId");

-- CreateIndex
CREATE INDEX "WalletSignerMismatch_walletAddress_idx" ON "WalletSignerMismatch"("walletAddress");

-- CreateIndex
CREATE INDEX "WalletSignerMismatch_resolvedAt_idx" ON "WalletSignerMismatch"("resolvedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WalletSignerMismatch_eventId_reason_key" ON "WalletSignerMismatch"("eventId", "reason");
