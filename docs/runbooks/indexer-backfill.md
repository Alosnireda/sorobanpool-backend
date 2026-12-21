# Runbook: indexer start and backfill

Soroban RPC keeps contract events only for a limited window (about 7 days on testnet; check `getHealth.oldestLedger`).
The indexer reads events from RPC, so anything older than the window cannot be fetched from RPC.

## Fresh install
With no row in `IndexerCursor` and `INDEXER_START_LEDGER` unset, the indexer starts
`RETENTION_MARGIN_LEDGERS` (60, about 5 minutes) inside the retention window and logs:

```
[indexer] no cursor yet: starting near the oldest retained ledger (N, oldest M); earlier events, if any, need a backfill
```

The margin exists because the window slides forward while the first request is in flight.
While catching up, the `indexer_lag_ledgers` gauge exported on `/v1/metrics` is high, `GET /health` reports
`indexer: degraded`, and the lag alert fires; all clear once the cursor reaches the tip. Poll sizes grow toward
`INDEXER_BATCH_LEDGERS` when RPC responses are fast and shrink toward `INDEXER_BATCH_MIN_LEDGERS` when responses
are slow or fail.
The alert threshold is `INDEXER_LAG_ALERT_LEDGERS` (default 20 ledgers).

## Explicit start
`INDEXER_START_LEDGER=<ledger>` is honoured strictly. If it is older than the retention window the indexer refuses
to run (`behind the RPC event retention window`) rather than skip history. Use it when you know the deploy ledger of
the contracts and it is still retained.

## Behind retention (cursor exists)
If the indexer was down longer than the window, every tick fails with `backfill required` and the alert fires.
Events between the cursor and `oldestLedger` must come from an archive source:

1. Export the missing ledger range from a full-history source (a Galexie / ledger-metadata data lake, or a
   Hubble/BigQuery export of `history_contract_events`) filtered to the contract IDs in `DEPLOYMENTS_FILE`.
2. Stop the live indexer so it cannot race the replay. Insert raw events into `ChainEvent` with their `processedAt`
   unset; event IDs are unique and imports are idempotent.
3. Preview the inclusive range, then replay it:

   ```sh
   pnpm indexer:backfill -- --from 100000 --to 101000 --dry-run
   pnpm indexer:backfill -- --from 100000 --to 101000
   ```

   Run this from a deployment checkout with the compiled `dist/indexer/backfill-cli.js` and database environment
   configured. The command processes only unprocessed `ChainEvent` rows, reports progress, and does not change the
   live cursor. Re-running a completed range is safe.
4. Set `IndexerCursor.lastLedger` to the last ledger you imported, inside the retention window, and restart the indexer.
5. Run the `reconcile` job and confirm there is no escrow mismatch.

Read models are rebuildable from `ChainEvent` at any time (brief 7.3), so a bad projection can be fixed by truncating
the read-model tables, clearing the corresponding `processedAt` markers, and replaying the full retained range.
