CREATE TABLE "AnchorTransferTransition" (
    "id" TEXT NOT NULL,
    "transferId" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnchorTransferTransition_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AnchorTransferTransition_transferId_createdAt_idx" ON "AnchorTransferTransition"("transferId", "createdAt");

ALTER TABLE "AnchorTransferTransition"
ADD CONSTRAINT "AnchorTransferTransition_transferId_fkey"
FOREIGN KEY ("transferId") REFERENCES "AnchorTransfer"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "AnchorWebhookEvent" (
    "id" TEXT NOT NULL,
    "anchor" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "transferId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnchorWebhookEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AnchorWebhookEvent_anchor_eventId_key" ON "AnchorWebhookEvent"("anchor", "eventId");

CREATE INDEX "AnchorWebhookEvent_transferId_createdAt_idx" ON "AnchorWebhookEvent"("transferId", "createdAt");

ALTER TABLE "AnchorWebhookEvent"
ADD CONSTRAINT "AnchorWebhookEvent_transferId_fkey"
FOREIGN KEY ("transferId") REFERENCES "AnchorTransfer"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
