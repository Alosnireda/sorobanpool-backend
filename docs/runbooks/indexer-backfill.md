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
`indexer: degraded`, and the lag alert fires; all clear once the cursor reaches the tip (1,000 ledgers per tick).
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
2. Insert them into `ChainEvent` (the table is idempotent by event id) and replay them through the projector.
3. Set `IndexerCursor.lastLedger` to the last ledger you imported, inside the retention window, and restart.
4. Run the `reconcile` job and confirm there is no escrow mismatch.

Read models are rebuildable from `ChainEvent` at any time (brief 7.3), so a bad projection can be fixed by truncating
the read-model tables and replaying.

## Event registry check at startup (#261)

Every role compares `src/chain/artifacts/events.json` (vendored from the contracts) with the events the indexer
decoder knows: those with a projector handler plus those explicitly ignored. On a mismatch it logs one JSON line:

- `{"msg":"event_registry_unknown","events":[...]}`: the contracts declare events the decoder does not know. A new
  contract version may emit them, and the indexer would stall on the first one (`no projector handler for ...`).
  Add a handler in `src/indexer/projector.ts` or list the event in `IGNORED_EVENTS`.
- `{"msg":"event_registry_stale","events":[...]}`: the decoder handles events the artifacts no longer list.
  Harmless at runtime; remove the handler once the old contract version is gone.

With `EVENT_REGISTRY_STRICT=true` an unknown event refuses startup instead of only warning. Enable it in
environments where an upgraded contract must never be indexed by a backend that does not understand it.
