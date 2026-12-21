# 0011 Idempotency keys on transaction submits

**Status.** Accepted. Applies to `src/app/tx.controller.ts`, the `IdempotencyKey` model in `prisma/schema.prisma`,
and the maintenance job in `src/workers/maintenance.ts`.

## Context

`POST /v1/tx/submit` is the one route where a client can spend the fee sponsor's money and change on-chain state:
the client sends a prepared transaction plus its signed authorization entries, the relayer inspects it, signs as
sponsor and submits. Retries are not an edge case here — traders are on mobile networks in Nigeria and a submit that
times out on the client may well have landed. Without a guard, one double tap or one network retry becomes a second
contract call and a second fee.

A second kind of idempotency already exists in the codebase and is worth naming so the two are not confused: the
attestor dedupes *by meaning* — the key is `(userId, providerRef, level)` within the current UTC day (`#303`,
`src/verification/attestor.ts`) — while a keeper action is deduped *by the contract itself*, which re-checks every
condition and refuses a repeat ([ADR 0002](0002-interval-scheduler-instead-of-bullmq.md)). This ADR records the third
kind, the **client-supplied idempotency key**, and why it is shaped the way it is.

## Scope and lifetime

- **One route.** The key guards `POST /v1/tx/submit` only. It is a body field, `idempotencyKey`
  (`z.string().min(8).max(100)`), not the `Idempotency-Key` HTTP header.
- **One user.** The `IdempotencyKey` row stores `key` (primary key), `userId`, a nullable `response` JSON and
  `createdAt`. The key is therefore scoped to `(route, user)`: the same string used by another user is a conflict,
  not a replay (see below).
- **What it stores.** On success the route persists the response body it returned, so a replay hands back the same
  `{ hash, contractId, fn, returnValue }` without touching the chain again.
- **Lifetime.** Rows are permanent until the maintenance job `purgeIdempotencyKeys` deletes those older than
  `IDEMPOTENCY_RETENTION_DAYS` (default **7 days**), in bounded batches so one run never holds a long lock. The
  guarantee is therefore "for the retention window", which matches how long a real client retry can plausibly arrive;
  after that the same key could in principle be reused.

## Conflict handling

The route is a small state machine over the key's primary key:

1. **Look up the key.** `findUnique({ key })`:
   - Row exists, `userId` differs → `400 KEY_IN_USE`. A client can never read another user's result, and cannot
     squat on a key someone else owns.
   - Row exists, `response` is present → **replay** the stored body (`200`, byte-identical to the first call).
   - Row exists, `response` is null → the first request is still in flight → `400 IN_PROGRESS`.
2. **First request.** If the key is free, the route validates the body, inspects the transaction (allow-list, fee
   cap, wallet binding) and runs the sponsorship policy, and only then **inserts the row** — the insert *is* the
   atomic claim. Because `key` is the primary key, a racing duplicate cannot create a second row.
3. **Submit.** The row is claimed before the chain call and updated with the response after it succeeds.
4. **Failure releases the key.** If the chain call throws, the row is **deleted**, so the client may retry the same
   key — a failed submit is not "used up". The maintenance purge and the `IN_PROGRESS` state are the only other ways
   a key is retired.

Both error codes are public and documented in [docs/errors.md](../errors.md); the flow is pinned by the tests in
`test/api.spec.ts` ("submits once per idempotency key and replays the stored result", "frees the idempotency key
when the chain call fails").

Two boundaries are worth stating plainly:

- **The claim is not consumed by authorization failures.** Validation, inspection and the sponsorship policy run
  *before* the insert, so a rejected request leaves no key behind.
- **A crash between the claim and the update leaves an `IN_PROGRESS` row** with no response until the purge removes
  it. That is conservative (the client keeps being told the first attempt is in flight); a losing insert on the
  unique key is not yet mapped to `IN_PROGRESS`, so two requests that interleave the lookup and the claim are a known
  rough edge rather than a clean answer.

## Alternatives considered

- **The `Idempotency-Key` HTTP header** (the IETF draft many APIs follow). More standard and keeps the body free of
  transport concerns, but it would have to be threaded through every controller and DTO; the body field is what the
  API, the client and the tests already use. Revisit if more routes adopt idempotency.
- **A derived key instead of a client-supplied one** (for example a hash of `txXdr`). Removes the need for clients to
  invent and keep a key, but the same intent re-prepared is a different transaction, so a retry would still be
  unbounded; and it gives the client no way to express "this is the same request".
- **A Redis lock (`SET NX` with a TTL).** Fast and self-expiring, but there is no Redis in the development
  environment ([ADR 0002](0002-interval-scheduler-instead-of-bullmq.md)), it is not durable across a restart, and it
  would not store the response to replay.
- **A row lock (`SELECT … FOR UPDATE`) or an advisory lock** so a duplicate blocks until the first finishes. Holds a
  database connection for the whole chain round-trip (seconds) and still needs the stored response; the explicit
  `IN_PROGRESS` answer is cheaper and doesn't pin a connection.
- **A "done" marker without the response.** Smaller rows, but the client would have to recover the transaction hash
  from the chain on every replay; storing the body is what makes a replay a true no-op for the client.
- **Rely on the contract to dedupe, as the keeper does.** Works for permissionless keeper calls, which the contract
  re-checks, but a user submit is not naturally keyed: a retry builds a fresh transaction, so the contract has no
  way to tell it apart from a genuine second commit.
- **Never expiring keys.** Simplest correctness, unbounded growth in a table nothing reads after a week; the purge
  job bounds it (retention table: [docs/data-retention.md](../data-retention.md)).

## Consequences

- Replays return the stored JSON, so the response must stay serialisable — `BigInt` return values are stringified
  before they are written.
- `IN_PROGRESS` and `KEY_IN_USE` are part of the public contract; a client that retries must be prepared to see
  `IN_PROGRESS` while the first attempt is still running and to reuse the *same* key.
- The key is per user and per route: two users cannot share one, which closes the "pre-claim someone else's key"
  hole at the cost of a `400` for a client that reuses a key across accounts.
- Idempotency for money is only one of three layers here: the client key (this ADR) for submits, the contract's own
  re-checks for keeper actions ([ADR 0002](0002-interval-scheduler-instead-of-bullmq.md)), and the attestor's
  same-day `(userId, providerRef, level)` key for on-chain attestations (`#303`). They deliberately do not share an
  implementation.

## References

- Route and guard: `src/app/tx.controller.ts`, `src/app/http.ts`
- Storage and schema: `prisma/schema.prisma` (`IdempotencyKey`), [docs/architecture.md](../architecture.md) (ERD)
- Lifetime: `src/workers/maintenance.ts` (`purgeIdempotencyKeys`), `src/config/env.ts`
  (`IDEMPOTENCY_RETENTION_DAYS`), [docs/data-retention.md](../data-retention.md)
- Public behaviour: [docs/errors.md](../errors.md) (`KEY_IN_USE`, `IN_PROGRESS`), [docs/guide.md](../guide.md)
- Tests: `test/api.spec.ts`, `src/workers/maintenance.spec.ts`
