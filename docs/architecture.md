# Architecture
See the build brief sections 4 and 7. The backend cannot move escrowed funds; contracts are the source of truth.

## Data model

The entity-relationship diagram below is generated from `prisma/schema.prisma`. To regenerate it after a schema change run:

```bash
pnpm docs:erd
```

<!-- ERD:START -->

```mermaid
erDiagram
    User {
        String id
        String phone
        String displayName
        String walletAddress
        String status
        DateTime createdAt
    }
    UserRole {
        String userId
        String role
        Int level
        String verHash
    }
    Passkey {
        String id
        String userId
        String credentialId
        Bytes publicKey
        Int counter
        String transports
        String label
        DateTime lastUsedAt
        DateTime createdAt
    }
    PasskeyChallenge {
        String id
        String userId
        String challenge
        String kind
        DateTime expiresAt
    }
    OtpChallenge {
        String id
        String phone
        String codeHash
        DateTime expiresAt
        Int attempts
        Boolean consumed
        DateTime createdAt
    }
    Session {
        String id
        String userId
        String refreshHash
        DateTime expiresAt
        DateTime revokedAt
        DateTime createdAt
    }
    TraderProfile {
        String userId
        String market
        String state
        String lga
        String cluster
    }
    SupplierProfile {
        String userId
        String businessName
        String cacNumber
        String address
        String state
        String lga
        String categories
        Json deliveryAreas
        String bankName
        String bankAccountMasked
        String kybStatus
        String kybRecordId
        DateTime submittedAt
    }
    VerificationRecord {
        String id
        String userId
        String kind
        String provider
        String providerRef
        Json result
        String status
        DateTime createdAt
    }
    Offer {
        String id
        String supplierId
        String title
        String brand
        String description
        String unitLabel
        String category
        Boolean perishable
        String images
        Json tiersNgn
        Json tiersUsdc
        String fxQuoteId
        Int moq
        Int maxUnits
        Int maxPerMember
        Int leadTimeHours
        Json deliveryAreas
        DateTime validUntil
        String offerHash
        Boolean priceOutlierFlag
        DateTime createdAt
        DateTime updatedAt
    }
    OfferRevision {
        String id
        String offerId
        String actorId
        String action
        Json snapshot
        DateTime createdAt
    }
    Pool {
        BigInt id
        String offerId
        String organizerAddress
        String supplierAddress
        String hubAddress
        String hubContact
        String hubHash
        Json pickupWindow
        String state
        Int totalUnits
        Int receivedUnits
        Int currentTierIdx
        Decimal currentUnitPrice
        Decimal finalUnitPrice
        Decimal advancePaid
        String offerHash
        DateTime filledAt
        DateTime acceptedAt
        DateTime dispatchedAt
        DateTime deliveredAt
        Int pickedUnits
        Decimal supplierNet
        Decimal platformFee
        Decimal organizerFee
        DateTime endedAt
        DateTime indexedAt
        Boolean allocationPending
        Boolean refundsPushed
        DateTime fillDeadline
        DateTime deadlineRemindedAt
        Decimal escrowBalance
        Decimal frozenAmount
        String shareSlug
        Int lastEventLedger
        String category
        String deliveryState
        String deliveryLga
        String cluster
    }
    PoolActivity {
        Int seq
        BigInt poolId
        String type
        String actor
        Int units
        Int tier
        Int ledger
        DateTime occurredAt
        Boolean aggregate
    }
    Commitment {
        BigInt poolId
        String memberAddress
        Int units
        Decimal paid
        Int allocatedUnits
        Decimal refundDue
        Decimal refundClaimed
        Boolean pickedUp
    }
    Dispute {
        BigInt id
        BigInt poolId
        String openerAddress
        String reason
        Int claimedUnits
        Decimal claimedAmount
        String state
        Json outcome
        String arbiterAddress
        DateTime openedAt
        DateTime slaDueAt
        Int lastEventLedger
        Int evidenceCount
        DateTime closedAt
    }
    Evidence {
        String id
        String ownerId
        BigInt poolId
        BigInt disputeId
        String kind
        String objectKey
        String sha256
        String mime
        DateTime createdAt
    }
    Bond {
        String supplierAddress
        Decimal total
        Decimal reserved
        Decimal slashRequested
        Decimal slashActual
        Int lastEventLedger
    }
    AnchorTransfer {
        String id
        String userId
        String kind
        String anchor
        String? anchorTxId
        Decimal amountNgn
        Decimal amountUsdc
        String status
        BigInt poolId
        DateTime createdAt
        DateTime updatedAt
    }
    AnchorTransferTransition {
        String id
        String transferId
        String? fromStatus
        String toStatus
        String reason
        DateTime createdAt
    }
    AnchorWebhookEvent {
        String id
        String anchor
        String eventId
        String transferId
        DateTime createdAt
    }
    FxQuote {
        String id
        String pair
        Decimal rate
        Json sources
        DateTime createdAt
    }
    ChainEvent {
        String id
        Int ledger
        String contract
        String topic
        Json payload
        DateTime processedAt
        DateTime closedAt
        BigInt poolId
        Boolean protected
    }
    IndexerCursor {
        String id
        Int lastLedger
        DateTime updatedAt
    }
    Notification {
        String id
        String userId
        String channel
        String template
        Json payload
        String status
        DateTime sentAt
        DateTime runAfter
        Int attempts
        String lastError
        DateTime createdAt
    }
    AuditLog {
        String id
        String actorId
        String action
        String target
        Json data
        DateTime at
    }
    PendingAdminAction {
        String id
        String action
        String target
        String actorId
        Json payload
        String status
        String approvedBy
        DateTime createdAt
        DateTime expiresAt
        DateTime resolvedAt
    }
    IdempotencyKey {
        String key
        String userId
        Json response
        DateTime createdAt
    }
    ConfirmationReminder {
        BigInt poolId
        String userId
        DateTime sentAt
    }
    SponsorUsage {
        String userId
        String day
        Int count
    }
    ReputationTier {
        String subject
        String role
        Int tier
    }
    PendingPool {
        String id
        String hubHash
        String offerId
        String organizerAddress
        String hubAddress
        String hubContact
        Json pickupWindow
        DateTime fillDeadline
        String shareSlug
        String cluster
        DateTime createdAt
    }
    User }o--|| UserRole : ""
    User }o--|| Passkey : ""
    User }o--|| Session : ""
    User |o--|| TraderProfile : ""
    User |o--|| SupplierProfile : ""
    Offer }o--|| OfferRevision : ""
    AnchorTransfer ||--o{ AnchorTransferTransition : ""
    AnchorTransfer ||--o{ AnchorWebhookEvent : ""
```

<!-- ERD:END -->

## Provider callbacks and webhooks

External providers (KYC/KYB vendors, the naira anchor, the SMS gateway) are untrusted inputs. Any inbound callback
must be signature-verified over the raw body, timestamp-bounded, and replay-protected before a field is trusted; the
shared contract, the per-provider table and published test vectors are in
[docs/webhook-security.md](webhook-security.md). The mock anchor has a signed, replay-bounded callback route on
non-production networks; licensed-anchor and KYC vendor callback adapters remain planned.

## Decisions
Decisions are recorded in [docs/decisions/](decisions/).
- [0008 Object storage and hosting](decisions/0008-object-storage.md): S3-compatible, private buckets, files served through the API with 5-minute signed URLs.
- [0009 Refunds are pull-first, with keeper pushes as the backstop](decisions/0009-refund-push-vs-pull.md): `claim_refund` for members, `push_refunds` in batches of 25 from the keeper.
- [0010 PostgreSQL 16 and Prisma for the primary datastore](decisions/0010-postgres-and-prisma.md): Postgres for ACID and exact numerics, Prisma for the schema of record, committed SQL migrations checked by `scripts/lint-migrations.ts`.
- [0011 Idempotency keys on transaction submits](decisions/0011-idempotency-keys.md): a client-supplied key claims `POST /v1/tx/submit` once, replays the stored result, and is purged after `IDEMPOTENCY_RETENTION_DAYS`.

## Raw chain-event retention (#90)

`ChainEvent` is the replay log used to rebuild read models. Its retention policy is:

- **Final pools** (`Settled`, `Expired`, `Failed`, `Cancelled`): events older than `CHAIN_EVENT_RETENTION_DAYS` (180 days by default, measured from the ledger close time) are pruned.
- **Non-final pools**: every event is kept regardless of age, because the pool can still change and must remain rebuildable from its first event.
- **Events with no pool** (config, registry, reputation, bond, wallet): pruned on the same schedule; they never contribute to a pool rebuild.
- **Events with unknown pool ownership**: marked `protected` at ingest and never pruned automatically.

`pruneChainEvents` in `src/workers/maintenance.ts` runs inside the maintenance runner. It scans in bounded batches
(`batchSize` rows per query, `maxBatches` queries per run) ordered by close time, so a large backlog drains over several
ticks without long locks. The indexer cursor and the projected `Pool`, `Commitment`, `Dispute` and `Bond` rows are never
pruned: they are the current read model, not history.
