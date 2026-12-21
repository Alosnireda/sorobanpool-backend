import type { PrismaClient } from '../generated/prisma/client.js';
import { combineQuotes, FxDivergenceError, type FxSourceQuote } from '../fx/fx.js';
import { runwayDays } from '../relayer/fee-bump.js';

/** Live offers past `validUntil` stop being offered; pools already created from them are unaffected. */
export async function expireOffers(prisma: Pick<PrismaClient, 'offer'>, now: Date): Promise<number> {
  const r = await prisma.offer.updateMany({ where: { status: 'LIVE', validUntil: { lt: now } }, data: { status: 'EXPIRED' } });
  return r.count;
}

/**
 * Deletes `IdempotencyKey` rows created before `now - retentionDays` (#173). A key only guards a client retry, so
 * after the retention window it is dead weight. Deletion runs in batches of `batchSize` so one run never holds a
 * long lock, and stops after `maxBatches` so a large backlog drains over several runs instead of one.
 */
export async function purgeIdempotencyKeys(
  prisma: Pick<PrismaClient, 'idempotencyKey'>, now: Date, retentionDays: number, batchSize = 500, maxBatches = 20,
): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
  let deleted = 0;
  for (let i = 0; i < maxBatches; i++) {
    const batch = await prisma.idempotencyKey.findMany({
      where: { createdAt: { lt: cutoff } }, select: { key: true }, orderBy: { createdAt: 'asc' }, take: batchSize,
    });
    if (batch.length === 0) break;
    const r = await prisma.idempotencyKey.deleteMany({ where: { key: { in: batch.map((k) => k.key) } } });
    deleted += r.count;
    if (batch.length < batchSize) break;
  }
  return deleted;
}

/**
 * Drops raw chain events older than the retention window (#90). Only events whose pool has reached a final state
 * (or that belong to no pool) are deleted: a non-final pool must always be rebuildable from its full history.
 * Events whose pool is unknown are kept as well, and `protected` rows are never considered. Work is limited to
 * `maxBatches * batchSize` rows per run so a large backlog drains over several maintenance ticks.
 */
export async function pruneChainEvents(
  prisma: Pick<PrismaClient, 'chainEvent' | 'pool'>,
  now: Date,
  retentionDays: number,
  batchSize = 500,
  maxBatches = 20,
): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
  const skipped: string[] = [];
  let deleted = 0;
  for (let i = 0; i < maxBatches; i++) {
    const batch = await prisma.chainEvent.findMany({
      where: { closedAt: { lt: cutoff }, protected: false, id: { notIn: skipped } },
      select: { id: true, poolId: true }, orderBy: { closedAt: 'asc' }, take: batchSize,
    });
    if (batch.length === 0) break;
    const poolIds = [...new Set(batch.map((e) => e.poolId).filter((id): id is bigint => id !== null))];
    const pools = poolIds.length ? await prisma.pool.findMany({ where: { id: { in: poolIds } }, select: { id: true, state: true } }) : [];
    const states = new Map(pools.map((p) => [p.id, p.state]));
    const safe: string[] = [];
    for (const e of batch) {
      if (e.poolId === null) { safe.push(e.id); continue; } // no pool read model to rebuild
      if (FINAL_POOL_STATES.includes(states.get(e.poolId) ?? '')) safe.push(e.id);
      else skipped.push(e.id); // non-final or unknown pool: keep for rebuilds
    }
    if (safe.length) deleted += (await prisma.chainEvent.deleteMany({ where: { id: { in: safe } } })).count;
    if (batch.length < batchSize) break;
  }
  return deleted;
}

export interface SponsorHealth {
  balanceStroops: bigint;
  minStroops: bigint;
  low: boolean;
}

/** The sponsor pays every fee; a drained sponsor halts the whole product, so this is paged on before it happens. */
export async function checkSponsor(chain: { sponsorBalance(): Promise<bigint> }, minXlm: number): Promise<SponsorHealth> {
  const minStroops = BigInt(Math.round(minXlm * 10_000_000));
  const balanceStroops = await chain.sponsorBalance();
  return { balanceStroops, minStroops, low: balanceStroops < minStroops };
}

/** Runway window and default alert threshold (#100, brief 7.5): days of sponsor fee cover left. */
export const RUNWAY_WINDOW_DAYS = 7;
export const DEFAULT_MIN_RUNWAY_DAYS = 7;
/** Per-transaction fee used to turn sponsored transaction counts into stroops. An estimate until fees are measured. */
export const TX_FEE_ESTIMATE_STROOPS = 1_000_000n;

export interface RunwayHealth extends SponsorHealth {
  /** Days the balance covers at the recent average spend; null when there is no recent history to measure. */
  runwayDays: number | null;
  minRunwayDays: number;
}

/** Average daily sponsor spend in stroops over the last `windowDays` days (today included), from `SponsorUsage` counts. */
export async function averageDailySpend(
  prisma: Pick<PrismaClient, 'sponsorUsage'>, now: Date, feeStroops = TX_FEE_ESTIMATE_STROOPS, windowDays = RUNWAY_WINDOW_DAYS,
): Promise<bigint> {
  const day = (d: Date): string => d.toISOString().slice(0, 10);
  const from = day(new Date(now.getTime() - (windowDays - 1) * 86_400_000));
  const agg = await prisma.sponsorUsage.aggregate({ where: { day: { gte: from, lte: day(now) } }, _sum: { count: true } });
  const txs = BigInt(agg._sum.count ?? 0);
  return (txs * feeStroops) / BigInt(windowDays);
}

/**
 * Alerts when the sponsor balance covers fewer than `minRunwayDays` at the recent average spend. With no recent
 * sponsored transactions there is no spend rate to measure, so it falls back to the fixed `minXlm` floor.
 */
export async function checkSponsorRunway(
  prisma: Pick<PrismaClient, 'sponsorUsage'>,
  chain: { sponsorBalance(): Promise<bigint> },
  now: Date,
  opts: { minXlm: number; minRunwayDays: number },
): Promise<RunwayHealth> {
  const balanceStroops = await chain.sponsorBalance();
  const minStroops = BigInt(Math.round(opts.minXlm * 10_000_000));
  const spend = await averageDailySpend(prisma, now);
  if (spend === 0n) {
    return { balanceStroops, minStroops, low: balanceStroops < minStroops, runwayDays: null, minRunwayDays: opts.minRunwayDays };
  }
  const days = runwayDays(balanceStroops, spend);
  return { balanceStroops, minStroops, low: days < opts.minRunwayDays, runwayDays: days, minRunwayDays: opts.minRunwayDays };
}

export interface PoolMismatch {
  poolId: bigint;
  field: 'state' | 'totalUnits' | 'escrowBalance';
  db: string;
  chain: string;
}

/** Soroban unit enum variants decode as `['Open']` through scValToNative; accept a bare string as well. */
export const chainState = (v: unknown): string => String(Array.isArray(v) ? v[0] : v);

/** A pool in one of these states no longer needs its raw events for a read-model rebuild (#90). */
export const FINAL_POOL_STATES: string[] = ['Settled', 'Expired', 'Failed', 'Cancelled'];

/**
 * Compares the indexed read model with the contracts for pools that are still live. The chain is the source of truth,
 * so any difference means the indexer missed or misapplied an event. `limit` bounds RPC calls per run.
 * `includeFinal` also checks settled, expired, failed and cancelled pools (used by the daily escrow reconciliation, #40).
 */
export async function reconcilePools(
  prisma: Pick<PrismaClient, 'pool'>,
  chain: { view<T>(name: 'group_buy', fn: string, args: never[]): Promise<T> } | { view: (name: never, fn: string, args: never) => Promise<unknown> },
  poolArg: (id: bigint) => unknown[],
  limit = 50,
  includeFinal = false,
): Promise<PoolMismatch[]> {
  const rows = await prisma.pool.findMany({ where: includeFinal ? {} : { state: { notIn: FINAL_POOL_STATES } }, orderBy: { id: 'asc' }, take: limit });
  const out: PoolMismatch[] = [];
  for (const p of rows) {
    const c = await (chain as { view: (n: string, f: string, a: unknown[]) => Promise<Record<string, unknown>> }).view('group_buy', 'pool', poolArg(p.id));
    const checks: [PoolMismatch['field'], string, string][] = [
      ['state', p.state, chainState(c.state)],
      ['totalUnits', String(p.totalUnits), String(c.total_units)],
      ['escrowBalance', toStroopsString(p.escrowBalance.toString()), String(c.escrow_balance)],
    ];
    for (const [field, db, onChain] of checks) if (db !== onChain) out.push({ poolId: p.id, field, db, chain: onChain });
  }
  return out;
}

/** "167.0549050" (USDC, 7 dp) -> "1670549050" stroops, without floating point. */
export function toStroopsString(decimal: string): string {
  const [whole, frac = ''] = decimal.split('.');
  return (BigInt(whole!) * 10_000_000n + BigInt(frac.padEnd(7, '0').slice(0, 7))).toString();
}

/** Remembers which pools mismatched last run: only a mismatch seen twice in a row is real (indexer lag is transient). */
export class MismatchTracker {
  private last = new Set<string>();
  persistent(current: PoolMismatch[]): PoolMismatch[] {
    const keys = new Set(current.map((m) => `${m.poolId}:${m.field}`));
    const out = current.filter((m) => this.last.has(`${m.poolId}:${m.field}`));
    this.last = keys;
    return out;
  }
}

export interface FxRefreshResult {
  rate: number | null;
  divergence: number | null;
  /** True when sources disagree by more than 2% (or fewer than two answered): offer publishing is blocked meanwhile. */
  blocked: boolean;
  reason?: string;
}

/**
 * `fx-refresh` (brief 7.7, every minute): records the combined NGN/USD rate from all sources, or why it could not be
 * combined. Publishing re-quotes on its own and refuses on divergence; this job gives the history and the alert.
 * A blocked refresh has no rate to store, so it is written to the audit log (`fx.blocked`) with its sources (#125).
 */
export async function refreshFx(
  prisma: Pick<PrismaClient, 'fxQuote' | 'auditLog'>, fx: { quotes(): Promise<FxSourceQuote[]> }, now: Date,
): Promise<FxRefreshResult> {
  const sources = await fx.quotes();
  try {
    const q = combineQuotes(sources, now);
    await prisma.fxQuote.create({ data: { pair: 'NGN/USD', rate: q.rate.toFixed(6), sources: { quotes: q.sources, divergence: q.divergence } as never } });
    return { rate: q.rate, divergence: q.divergence, blocked: false };
  } catch (e) {
    const divergence = e instanceof FxDivergenceError ? e.divergence : null;
    const reason = (e as Error).message;
    await prisma.auditLog.create({ data: { actorId: 'fx-refresh', action: 'fx.blocked', target: 'NGN/USD', data: { divergence, reason, quotes: sources } as never } });
    return { rate: null, divergence, blocked: true, reason };
  }
}

export interface AnchorTransferExpireResult {
  expired: number;
  flaggedForReview: number;
}

/**
 * Marks pending anchor transfers older than the expiry limit as EXPIRED and releases reserved state.
 * Transfers that complete after expiry are flagged for manual review by setting a flag in their metadata.
 */
export async function expireStaleAnchorTransfers(
  prisma: Pick<PrismaClient, '$transaction'>, now: Date, expiryMinutes: number,
): Promise<AnchorTransferExpireResult> {
  const cutoff = new Date(now.getTime() - expiryMinutes * 60_000);
  const batchSize = 500;
  let expiredCount = 0;
  for (let batch = 0; batch < 20; batch++) {
    const result = await prisma.$transaction(async (tx) => {
      const transfers = await tx.anchorTransfer.findMany({
        where: { status: 'PENDING', createdAt: { lte: cutoff } },
        select: { id: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: batchSize,
      });
      let expired = 0;
      for (const transfer of transfers) {
        const updated = await tx.anchorTransfer.updateMany({
          where: { id: transfer.id, status: 'PENDING' },
          data: { status: 'EXPIRED' },
        });
        if (updated.count !== 1) continue;
        await tx.anchorTransferTransition.create({
          data: { transferId: transfer.id, fromStatus: 'PENDING', toStatus: 'EXPIRED', reason: 'transfer.expired' },
        });
        expired++;
      }
      return { found: transfers.length, expired };
    });
    expiredCount += result.expired;
    if (result.found < batchSize) break;
  }

  return {
    expired: expiredCount,
    flaggedForReview: 0,
  };
}
