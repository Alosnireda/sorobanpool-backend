# Runbook: a stuck keeper or indexer

The two background roles are started in `src/main.ts`:

| Role (`ROLE`) | Jobs | Source |
| --- | --- | --- |
| `indexer` | one poll: fetch events, store, project, advance the cursor (every 5 s) | `startIndexer` (`src/indexer/indexer.service.ts`) |
| `worker` | `keeper` (15 s), `ttl-extend` (1 h), `maintenance` (5 min), `notifier` (30 s), `fx-refresh` (1 min), `reconcile-daily` (24 h) | `startKeeper` … `startDailyReconcile` (`src/workers/runners.ts`) |

`INDEXER_EMBEDDED` / `KEEPER_EMBEDDED` run the same jobs inside whichever role has them set (the dev server runs both).

Each job runs `fn()` on a fixed interval through `every()`, which **never overlaps a tick with the next**. A tick slower
than the interval delays the following one silently; a tick that never returns freezes the job until the process is
restarted. A tick that throws is logged `[<name>] <message>`, reported to Sentry and counted, and the loop continues —
so a single failing dependency makes a job "stuck" without crashing the process.

**Behind vs. stuck.** *Behind* is running but not caught up (normal after a restart or a burst); it drains on its own.
*Stuck* is not making progress: a hung tick, a failing dependency every tick, or a dead loop. The rest of this page tells
the two apart before you touch anything.

## Symptoms and checks

Run these first; they separate "behind" from "stuck" and point at the failing dependency.

```sh
# Liveness vs. readiness (the role names itself)
curl -s "$BASE/v1/health"          # indexer: ok|degraded, role
curl -s "$BASE/v1/health/live"     # 200 even when a dependency is down
curl -s "$BASE/v1/health/ready"    # 503 with the failing checks when a dependency is down
# Indexer lag gauge (production needs -H "Authorization: Bearer $METRICS_TOKEN")
curl -s "$BASE/v1/metrics" | grep -E 'indexer_lag_ledgers|sp_notifications_(pending|failed)'
```

```sql
-- Indexer progress: how far behind, and how long since it moved.
SELECT "lastLedger", "updatedAt", now() - "updatedAt" AS since_move FROM "IndexerCursor" WHERE id = 'main';
SELECT max("ledger") AS tip_in_db, count(*) FILTER (WHERE "processedAt" IS NULL) AS unprocessed FROM "ChainEvent";
```

Indexer symptoms:

| Signal | Where | Meaning |
| --- | --- | --- |
| `GET /health` → `indexer: degraded`; `/health/ready` 503 naming `indexer` | health endpoints | lag over `INDEXER_LAG_ALERT_LEDGERS` (default 20), or behind the retention window |
| `indexer_lag_ledgers` rising across successive scrapes | `/v1/metrics` | the cursor is not keeping up with the tip — the most reliable "is it stuck" signal (it is recomputed from `getLatestLedger()` and the cursor at scrape time) |
| `indexer_batch_ledgers` | `/v1/metrics` | the next poll's adaptive ledger range; it grows after fast RPC responses and shrinks after slow or failed responses |
| `[indexer] ALERT lag=<n> ledgers` on every tick, with `n` shrinking | logs | catching up after downtime — **not stuck**; leave it |
| `[indexer] progress <from>..<to> processed=<n> lag=<n>` every `INDEXER_PROGRESS_LOG_LEDGERS` (1000) | logs | the backlog is visibly draining |
| `[indexer] <name> failed (...); retry <n> in <ms>ms` then `[indexer] <message>` | logs | an RPC call is failing; after a spent retry budget the tick throws (see `INDEXER_RETRIES`) |
| `[indexer] onApplied <contract>.<event>: <message>` | logs | a side effect *after* indexing (notification production, preview eviction) failed; the event is stored anyway — check the notifier |
| `indexer is behind the RPC event retention window (cursor N, oldest M); backfill required` | logs, every tick | the gap is older than RPC retains — a restart will **not** fix it; see [indexer-backfill](indexer-backfill.md) |
| `getEvents page limit ... reached ...; narrow INDEXER_BATCH_LEDGERS` | logs | one ledger range returned more pages than `INDEXER_EVENT_MAX_PAGES`; the tick fails instead of skipping events — tune the batch/page settings |
| no `[indexer]` lines **and** `indexer_lag_ledgers` climbing | logs + metrics | the loop is dead or frozen — restart (below) |

`IndexerCursor.updatedAt` is the latest successful poll time, even if the cursor is already caught up. Compare
`lastLedger` with the RPC tip (or use `GET /admin/indexer`) to see whether indexing is progressing. The `[indexer] ALERT`
line is printed by the runner *after* a successful tick, so a failing or dead indexer shows retry/error lines or nothing
at all, never the lag alert.

Keeper symptoms. The `keeper` job recomputes every due action from the database every tick and the contract re-checks
each condition, so a missing action shows up as a pool that stays in a state past its deadline:

| Signal | Where | Meaning |
| --- | --- | --- |
| `[keeper] ok=<n> refused=<n> errored=<n>` | logs | a tick that sent (or failed) something; **silence is normal when nothing is due** |
| `[keeper] <job> <id>: <message>` | logs | one action failed permanently after its retries (see `runKeeper`) |
| `[keeper] ... errored=<n>` repeating | logs | actions fail every tick — check the message and the dependency behind it |
| pools overdue | database (queries below) | the keeper is not running, or its tick throws before it can act |

```sql
-- Should have been closed by now (state Open past fillDeadline).
SELECT id, state, "fillDeadline" FROM "Pool" WHERE state = 'Open' AND "fillDeadline" < now() ORDER BY "fillDeadline";
-- Delivered with shortfall still to allocate.
SELECT id, state FROM "Pool" WHERE state = 'Delivered' AND "allocationPending" = true;
-- Final pools still holding escrow (refunds not pushed).
SELECT id, state, "escrowBalance" FROM "Pool"
  WHERE state IN ('Settled','Expired','Failed','Cancelled') AND "refundsPushed" = false AND "escrowBalance" > 0;
-- Open disputes past the arbitration SLA (SLA from config.get_params).
SELECT id, "openedAt" FROM "Dispute" WHERE state = 'OPEN' ORDER BY "openedAt";
```

**Keeper observability gap.** The `sp_keeper_*` counters/gauges and `sp_keeper_actions_total` are emitted only for jobs
constructed with the metrics registry, and `src/main.ts` does not currently pass one to the worker jobs (only the
indexer's `indexer_lag_ledgers` is exported). Until that is wired, treat the `[keeper]`/`[<job>]` log lines and the
database queries above as the source of truth. Turning the registry on for the worker role is the obvious follow-up.

## Safe restart steps

Shutdown is graceful by design. `SIGTERM`/`SIGINT` runs `installShutdown` (`src/app/shutdown.ts`): the API stops
accepting requests and drains in-flight ones, then every runner stops starting ticks and awaits the one in progress,
then the database and Redis are closed. The whole drain is capped at `SHUTDOWN_TIMEOUT_MS` (9 s); if it overruns (a
long SSE stream, or a tick blocked on a hung dependency call) the process exits with code 1, which is still fine.

A restart is safe because both jobs are idempotent, so it can never double-send or lose state:

- **Indexer.** The cursor is committed once per tick, `ChainEvent` is unique by event id, and `projector.apply` returns
  `false` for an event it has already applied. A restart resumes from `IndexerCursor.lastLedger`; overlap re-fetched from
  RPC is deduplicated. The only side effect, `onApplied` (notification production, preview-cache eviction), runs only
  for newly-applied events, so a replay does not re-send member SMS.
- **Keeper.** `keeperTick` recomputes the due set from the database each tick and the contract re-checks every
  condition, so a re-sent action returns `refused` (`Error(Contract, #n)`), which is expected and harmless. `push_refunds`
  sets `refundsPushed = true` only when the contract reports nothing left to push.

Steps:

1. **Identify the role.** `GET /health` returns `role`; or read `ROLE` (and any `*_EMBEDDED` flags) in the environment.
   Restart only the affected role — an indexer problem does not need the worker bounced.
2. **Restart gracefully**, so the in-flight tick drains:
   - Docker: `docker restart <container>` (SIGTERM, then SIGKILL after `stop_grace_period`).
   - Kubernetes: `kubectl rollout restart` / delete the pod; `terminationGracePeriodSeconds` should exceed the 9 s drain.
   - Bare process: send `SIGTERM` and let it exit 0.
3. **Watch it recover.**
   - indexer: `[indexer] progress ...` resumes and `indexer_lag_ledgers` falls back under the threshold; `GET /health`
     returns `indexer: ok` and `/health/ready` returns 200.
   - worker: the due pools from the queries above move state on the next tick(s), and `[keeper] ok=...` reappears.
4. **If it does not recover**, it is not a "hung process" problem — go to **Escalation points**.

Do **not**:

- Delete the `IndexerCursor` row to unstick a lagging indexer: a fresh start jumps to just inside the retention window
  and silently skips everything before it (see [indexer-backfill](indexer-backfill.md)).
- Set `INDEXER_START_LEDGER` forward to "jump" the cursor: it is honoured only when there is no cursor, and skipping
  history leaves the read models wrong and the reconcile alert firing.
- Truncate the read-model tables (`Pool`, `Commitment`, `Dispute`, `Bond`) to clear a lag: rebuilding read models is for
  *wrong* projections ([restore-and-rebuild](restore-and-rebuild.md)), never for lag, and it is wasted work here.
- Scale the `worker` role past one replica. The scheduler is in-process ([ADR 0002](../decisions/0002-interval-scheduler-instead-of-bullmq.md));
  a second replica would both send keeper transactions and duplicate notifications, and the notifier does not coordinate.
  (`KEEPER_EMBEDDED=true` counts as a second worker — run it only where the worker role is not running.)

## Escalation points

Page the on-call owner for the affected area and open an incident. Escalate when:

- **Behind the retention window.** `backfill required` will not clear with a restart; it needs an archive source. Follow
  [indexer-backfill](indexer-backfill.md) — this is the highest-urgency indexer case.
- **A dependency is down, not the process.** `ECONNREFUSED`/`ETIMEDOUT`/`429`/`503` on every tick means RPC or the
  database is unavailable; restarting the role will not help. Escalate to infrastructure and check the RPC provider status.
- **The database is the dependency.** Readiness reports `database`/`databasePool` failing, or logs show
  `pool exhausted`/lock timeouts. Escalate to whoever owns PostgreSQL; a saturated pool blocks both roles.
- **A tick is hung.** `every()` has no per-call deadline (unlike the 2 s readiness probes), so a blocked RPC/provider
  call holds the tick. Restart to clear it, and file an issue if it recurs — the fix is a deadline on the call.
- **A permanent keeper error repeats across restarts.** An unexpected `Error` (not a contract refusal) or a projector
  throw (`no projector handler`, `unknown pool`) is a code-level fault; file an issue with the pool/dispute id and the
  message. Progress on those rows stops until it is fixed.
- **Read-model drift.** `[reconcile] ALERT pool N field: db=... chain=...` (maintenance) or
  `[reconcile-daily] ALERT ...` persisting for two or more runs means projections are wrong, not merely lagging; follow
  [restore-and-rebuild](restore-and-rebuild.md).
- **The sponsor is empty.** A drained sponsor stops every keeper transaction; see
  [sponsor-account](sponsor-account.md).
- **`sp_notifications_failed` growing / notifier stalled.** The notifier is a separate job with its own failure mode;
  see [notifications-and-maintenance](notifications-and-maintenance.md).

Record the restart time, the role, the last `IndexerCursor.lastLedger` (indexer) or the overdue pool ids (keeper), and
the deciding log line in the incident.

## Dev-environment walkthrough

The behaviours this runbook depends on can be exercised locally with the dev server (PGlite + the real testnet chain,
with the indexer and keeper embedded on short intervals):

```sh
SPONSOR_SECRET=$(stellar keys show sp-dev) DEPLOYMENTS_FILE=deployments/testnet.json pnpm dev:server   # :3100
```

- **Indexer lag / catch-up.** Start with `INDEXER_START_LEDGER=<recent tip - 5>` and watch `[indexer] progress` /
  `indexer_lag_ledgers` drain, then `GET /health` return `indexer: ok`. The threshold and the "behind retention" boundary
  are asserted in `src/indexer/indexer.spec.ts` (`alerts when lag exceeds 20 ledgers and errors when behind the retention
  window`, `an explicit start below retention fails instead of silently skipping history`).
- **Keeper due actions / retries.** The decision table and the transient-vs-permanent classification are asserted in
  `src/keeper/keeper.spec.ts` (`dueActions`, `classifyKeeperError`, `runKeeper`), including the 1 s/3 s/9 s backoff and
  the `errored` count. `pnpm seed` loads pools in Open, Filled, Delivered and Settled states to watch the keeper act.
- **Graceful restart.** `Ctrl-C` (SIGINT) the dev server and confirm `SIGINT received: draining requests and background
  work` followed by a clean exit (`src/app/shutdown.ts`).

Verified so far by running the specs that assert each behaviour (no live stack needed):

```sh
pnpm exec vitest run src/keeper/keeper.spec.ts                          # 21 passed
pnpm exec vitest run src/indexer/indexer.spec.ts                        # 20 passed
pnpm exec vitest run src/app/shutdown.spec.ts src/health/health.controller.spec.ts   # 5 + 17 passed
```

These cover the lag threshold (exactly 20 is tolerated, above it alerts), the "behind retention" and below-retention
refusals, the RPC backoff (delays 100/200/250 capped, then the tick throws), the keeper due-action table and the
refused/transient/permanent classification with its 1 s/3 s/9 s retry, the `indexer: degraded` readiness signal, and the
graceful-shutdown drain (`SIGTERM received …`, `shutdown exceeded <n>ms; exiting` at exit code 1).

The end-to-end dev-server run (PGlite + testnet) needs a funded `SPONSOR_SECRET` and network access to the testnet RPC,
so it has not been rehearsed yet. On the first rehearsal, record here: the dev-server `[indexer] progress` /
`[keeper] ok=…` lines, the `IndexerCursor` row after a run, the `indexer_lag_ledgers` value before and after catching
up, and the exit code of a `Ctrl-C` stop.
