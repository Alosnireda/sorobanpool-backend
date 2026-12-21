import { mulDivFloor } from '../common/money.js';
import type { Tier } from '../pools/pricing.js';

export const MAX_DIVERGENCE = 0.02;
export const QUOTE_TTL_MS = 60_000;

export interface FxSourceQuote {
  source: string;
  /** NGN per 1 USD (USDC treated as 1 USD). */
  ngnPerUsd: number;
}

export interface FxQuote {
  rate: number;
  sources: FxSourceQuote[];
  divergence: number;
  at: Date;
}

export class FxDivergenceError extends Error {
  constructor(public readonly divergence: number) {
    super(`FX sources diverge by ${(divergence * 100).toFixed(2)}% (limit ${(MAX_DIVERGENCE * 100).toFixed(0)}%)`);
  }
}

/** Median of at least two sources; throws when they disagree by more than 2% so publishing is blocked. */
export function combineQuotes(sources: FxSourceQuote[], at: Date): FxQuote {
  const valid = sources.filter((s) => Number.isFinite(s.ngnPerUsd) && s.ngnPerUsd > 0);
  if (valid.length < 2) throw new Error('need at least two FX sources');
  const rates = valid.map((s) => s.ngnPerUsd).sort((a, b) => a - b);
  const min = rates[0]!;
  const max = rates[rates.length - 1]!;
  const divergence = (max - min) / min;
  const mid = Math.floor(rates.length / 2);
  const rate = rates.length % 2 ? rates[mid]! : (rates[mid - 1]! + rates[mid]!) / 2;
  if (divergence > MAX_DIVERGENCE) throw new FxDivergenceError(divergence);
  return { rate, sources: valid, divergence, at };
}

export const isQuoteFresh = (q: FxQuote, now: Date): boolean => now.getTime() - q.at.getTime() <= QUOTE_TTL_MS;

/** Relative spread between the highest and lowest valid source rate (the figure `combineQuotes` checks), or null with fewer than two. */
export function divergenceOf(sources: FxSourceQuote[]): number | null {
  const rates = sources.map((s) => s.ngnPerUsd).filter((r) => Number.isFinite(r) && r > 0);
  if (rates.length < 2) return null;
  const min = Math.min(...rates);
  return (Math.max(...rates) - min) / min;
}

/**
 * Reads the `sources` column of a stored FxQuote (#125). The fx-refresh job stores `{quotes, divergence}`; publishing
 * stored the bare list before that, so both shapes are accepted and divergence is derived when it was not stored.
 */
export function storedSources(json: unknown): { sources: FxSourceQuote[]; divergence: number | null } {
  if (Array.isArray(json)) return { sources: json as FxSourceQuote[], divergence: divergenceOf(json as FxSourceQuote[]) };
  const o = (json ?? {}) as { quotes?: FxSourceQuote[]; divergence?: number | null };
  const sources = o.quotes ?? [];
  return { sources, divergence: o.divergence ?? divergenceOf(sources) };
}

/**
 * NGN kobo-free price -> USDC stroops, rounded down (amounts owed to the supplier round down, as on-chain).
 * `rate` is NGN per USD; it is carried as a fixed-point integer so no float touches money.
 */
export function ngnToStroops(priceNgn: bigint, rate: number): bigint {
  const RATE_SCALE = 1_000_000n;
  const scaledRate = BigInt(Math.round(rate * Number(RATE_SCALE)));
  if (scaledRate <= 0n) throw new Error('invalid FX rate');
  return mulDivFloor(priceNgn * 10_000_000n, RATE_SCALE, scaledRate);
}

export interface NgnTier {
  minUnits: number;
  priceNgn: bigint;
}

/** Converts tiers and re-checks strict ordering, which rounding could break for near-equal prices. */
export function convertTiers(tiers: readonly NgnTier[], rate: number): Tier[] {
  const out = tiers.map((t) => ({ minUnits: t.minUnits, unitPrice: ngnToStroops(t.priceNgn, rate) }));
  out.forEach((t, i) => {
    if (t.unitPrice <= 0n) throw new Error(`tier ${i + 1} converts to a non-positive USDC price`);
    const prev = out[i - 1];
    if (prev && t.unitPrice >= prev.unitPrice) throw new Error(`tier ${i + 1} is not cheaper than tier ${i} in USDC`);
  });
  return out;
}

export const FX_STALE_ALERT_MS = QUOTE_TTL_MS * 2;

export interface FxFreshnessStatus {
  ageMs: number | null;
  stale: boolean;
  alert: string | null;
}

export function assessFxQuoteFreshness(
  latestQuoteAt: Date | null | undefined,
  now: Date,
  thresholdMs: number = FX_STALE_ALERT_MS,
): FxFreshnessStatus {
  if (!latestQuoteAt) {
    return { ageMs: null, stale: true, alert: 'No FX quote available' };
  }
  const ageMs = Math.max(0, now.getTime() - latestQuoteAt.getTime());
  const stale = ageMs > thresholdMs;
  return {
    ageMs,
    stale,
    alert: stale ? `FX quote stale (${ageMs}ms > ${thresholdMs}ms)` : null,
  };
}
