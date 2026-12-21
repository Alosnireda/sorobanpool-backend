import { Keypair, TransactionBuilder, type FeeBumpTransaction, type Transaction } from '@stellar/stellar-sdk';
import { SponsorshipError } from './allowlist.js';

/**
 * Refuses any inner transaction that carries more than one operation. The sponsor pays for the whole envelope, so an
 * extra operation (a transfer or a second call bundled into a sponsored one) would be paid for without being checked.
 */
export function assertSingleOperation(inner: Transaction): void {
  if (inner.operations.length !== 1) {
    throw new SponsorshipError(
      'UNEXPECTED_OPERATIONS',
      `expected exactly one operation, found ${inner.operations.length}; the transaction is not sponsored`,
    );
  }
}

/**
 * Wraps a user-signed inner transaction in a fee bump paid by the sponsor, so users never hold XLM.
 * `baseFee` must be at least the inner transaction's fee rate or Stellar rejects the bump.
 */
export function feeBump(
  sponsor: Keypair,
  inner: Transaction,
  networkPassphrase: string,
  baseFee: string,
): FeeBumpTransaction {
  assertSingleOperation(inner);
  if (BigInt(baseFee) < BigInt(Math.ceil(Number(inner.fee) / Math.max(inner.operations.length, 1)))) {
    throw new Error('fee bump base fee is lower than the inner transaction fee rate');
  }
  const bumped = TransactionBuilder.buildFeeBumpTransaction(sponsor, baseFee, inner, networkPassphrase);
  bumped.sign(sponsor);
  return bumped;
}

/** Runway in days given balance, average daily spend; the sponsor-balance job alerts below 7. */
export function runwayDays(balanceStroops: bigint, avgDailySpendStroops: bigint): number {
  if (avgDailySpendStroops <= 0n) return Number.POSITIVE_INFINITY;
  return Number(balanceStroops / avgDailySpendStroops);
}

export interface DynamicFeeConfig {
  multiplier: number;
  ceilingStroops: bigint;
  staticFallbackStroops: bigint;
  cacheTtlMs: number;
}

export const DEFAULT_DYNAMIC_FEE_CONFIG: DynamicFeeConfig = {
  multiplier: Number(process.env.FEE_BUMP_MULTIPLIER ?? 1.25),
  ceilingStroops: BigInt(process.env.FEE_BUMP_CEILING_STROOPS ?? '100000'),
  staticFallbackStroops: BigInt(process.env.FEE_BUMP_FALLBACK_STROOPS ?? '1000'),
  cacheTtlMs: 30_000,
};

export class DynamicFeeEstimator {
  private cachedFee: bigint | null = null;
  private cachedAtMs = 0;

  constructor(private readonly config: DynamicFeeConfig = DEFAULT_DYNAMIC_FEE_CONFIG) {}

  async getBaseFee(
    fetchFeeStroops: () => Promise<bigint>,
    nowMs = Date.now(),
  ): Promise<string> {
    if (this.cachedFee !== null && nowMs - this.cachedAtMs < this.config.cacheTtlMs) {
      return this.cachedFee.toString();
    }
    try {
      const networkFee = await fetchFeeStroops();
      const scaled = BigInt(Math.ceil(Number(networkFee) * this.config.multiplier));
      const bounded = scaled > this.config.ceilingStroops ? this.config.ceilingStroops : scaled;
      this.cachedFee = bounded > 0n ? bounded : this.config.staticFallbackStroops;
      this.cachedAtMs = nowMs;
      return this.cachedFee.toString();
    } catch {
      return this.config.staticFallbackStroops.toString();
    }
  }
}
