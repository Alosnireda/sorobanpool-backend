# 0010 PostgreSQL 16 and Prisma for the primary datastore

**Status.** Accepted. Applies to `prisma/`, `src/persistence/` and the generated client in `src/generated/prisma`.

## Context

The backend keeps a lot of state that has to agree with itself: pools, commitments, disputes, bonds, ledger
accounts and the raw chain-event log. The rules that guard it are relational (a commitment belongs to a pool, a
dispute belongs to a pool and an opener, a bond belongs to a supplier) and money-shaped: prices, refunds and escrow
figures that must never lose a decimal. At the same time the service must run on a laptop for contributors with no
Docker and no server, and it must be cheap to host in Nigeria.

Two decisions were taken early and never written down: which **datastore**, and which **data-access layer**. They
are recorded here. The choice of the in-process test database is a consequence and lives in
[ADR 0004](0004-pglite-for-database-tests.md).

## Options considered

### Datastore

| Option | Why not |
| --- | --- |
| **PostgreSQL 16+** (chosen) | — |
| SQLite | No real `DECIMAL`/`BIGINT` semantics, single writer, and a different engine from production; the money model in `prisma/schema.prisma` needs exact numerics and concurrent writes. |
| MySQL / MariaDB | Relational and capable, but weaker `JSON` and no ecosystem reason to add a second engine; Postgres is the one contributors already run. |
| MongoDB / a document store | Loses cross-document ACID: a pool, its commitments and its escrow figure must move together. Money modelling without a fixed schema is a liability. |
| Ledger-only, rebuild everything from chain events | The chain is the source of truth for money, but indexer lag, SSE and queries over offers/users/PII need a queryable store; the raw `ChainEvent` log is kept *inside* Postgres for exactly this reason. |

### Data access

| Option | Why not |
| --- | --- |
| **Prisma** (chosen) | — |
| Raw SQL over `pg` | Full control, but every row type and migration runner would be hand-written and re-reviewed; it also makes the PGlite test path (which speaks the Postgres wire protocol) no easier. |
| Drizzle / Kysely | Capable and lighter, but a second mental model; Prisma's single schema is also the source of the ERD and the DTO types, which is worth more here than a few KB of client. |
| TypeORM / Sequelize | Older, less type-safe schema-first story; migrations are less reviewable than plain SQL. |

## Decision

**PostgreSQL 16+ as the only database, accessed through Prisma with committed SQL migrations.**

- **Postgres** gives the relational integrity and true ACID the money model needs, native `DECIMAL`/`BIGINT` (so
  `Pool.id` is `BigInt` and prices/refunds are `Decimal`, never floats), `JSON` columns for the payloads that are
  genuinely open-ended (`Offer.tiersNgn`, `Dispute.outcome`, `ChainEvent.payload`), and conditional/atomic updates
  the read-model writes depend on (the claim-first `updateMany({ where: { status: 'PENDING' } })` in
  `MockAnchor.confirmDeposit` is only safe because the engine serialises it). It is also cheap to host and available
  as a managed service in Nigeria.
- **Prisma** because one file, `prisma/schema.prisma`, is the schema of record: the client under
  `src/generated/prisma` (generated on `postinstall`) gives typed access, the ERD in
  [docs/architecture.md](../architecture.md) is generated from it (`pnpm docs:erd`), and migrations are plain SQL a
  reviewer can read. It talks ordinary Postgres over the wire, which is what lets the same code run against a local
  server, a managed instance, and the in-process PGlite in tests ([ADR 0004](0004-pglite-for-database-tests.md)) —
  the runtime connection is `@prisma/adapter-pg` (`src/persistence/prisma-stores.ts`, `test/pg.ts`), while
  `prisma.config.ts` holds the schema path, the migrations path and the CLI's `DATABASE_URL`.
- Prisma is an access layer, not a cage: `$queryRaw`/`$executeRaw` are available when a query needs to beat the
  generated one, and the raw chain-event log keeps the read models rebuildable regardless of the ORM.

## Migration policy

Every schema change is a **committed migration** under `prisma/migrations/`, reviewed in the pull request like any
other SQL. Applied with `pnpm prisma:migrate:deploy`; the test harness applies the same files to PGlite
(`test/pg.ts`) and CI applies them to a real PostgreSQL 16 service. The rules:

- **Additive and expand/contract.** Add first, remove later. The linter refuses `DROP COLUMN` and `DROP TABLE` on a
  populated database: ship code that stops reading a column, then drop it in a *later* release.
- **No unsafe DDL on populated tables.** `node scripts/lint-migrations.ts` fails CI on `drop-column`, `drop-table`,
  `not-null-without-default` (an `ADD COLUMN … NOT NULL` with no `DEFAULT`), `non-concurrent-index` (a
  `CREATE INDEX` without `CONCURRENTLY` on a table the migration did not create) and `alter-column-type`. A statement
  that is genuinely safe is opted out *in review* with a reason:
  `-- migration-lint: allow drop-column nothing has read "legacyFlag" since v1.4`.
- **Treat money columns as additive.** `alter-column-type` exists because rewriting a `Decimal`/`BigInt` column can
  rewrite the whole table; change a money type by adding a new column and backfilling, never in place.
- **Baseline is frozen.** Migrations that predate the linter are listed in
  `scripts/migration-lint-baseline.json` and are not scanned; never add a new migration there.
- **Regenerate, don't hand-edit.** After a schema change, run `pnpm exec prisma generate`; the generated client is
  not committed (`src/generated/prisma`).
- **Read models are rebuildable.** `ChainEvent` stores raw events, so projection bugs are fixed by reprocessing
  rather than by a data migration; see the restore-and-rebuild runbook below.

## Consequences

- The client must be generated (`pnpm exec prisma generate`) after any schema change; a stale or missing client is
  the most common setup failure.
- Migrations are Postgres-specific SQL (`CONCURRENTLY` cannot run inside a transaction, for example), so the
  engine choice is load-bearing — there is no "swap the datasource" path.
- Development and tests run on PGlite for speed and hermeticity, with CI's `real-postgres` job (and the
  `TEST_DATABASE_URL` override) guarding against PGlite/Postgres behaviour drift.
- Backup and recovery are database-level; files live in object storage ([ADR 0008](0008-object-storage.md)), and the
  read models can be rebuilt from chain events.

## References

- Schema and config: `prisma/schema.prisma`, `prisma.config.ts`, `src/config/env.ts` (`DATABASE_URL`)
- Migration linter: `scripts/lint-migrations.ts`, `scripts/migration-lint-baseline.json`; policy in
  [CONTRIBUTING.md](../../CONTRIBUTING.md#migrations)
- Test database: [ADR 0004](0004-pglite-for-database-tests.md), `test/pg.ts`
- Generated ERD and data model: [docs/architecture.md](../architecture.md)
- Restore and read-model rebuild: [docs/runbooks/restore-and-rebuild.md](../runbooks/restore-and-rebuild.md)
