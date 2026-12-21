import type { PrismaClient } from '../generated/prisma/client.js';
import type { FxProvider } from '../app/services.js';
import { combineQuotes, ngnToStroops } from '../fx/fx.js';

/**
 * Naira on/off-ramp abstraction (brief 7.10). The real implementation is SEP-24/SEP-6 against a licensed anchor and
 * is blocked on brief section 17 (anchor choice, contract-account support, licensing). Until then only `MockAnchor`
 * exists, and it must never be wired up on mainnet.
 */
export type TransferStatus = 'PENDING' | 'COMPLETED' | 'FAILED' | 'EXPIRED';

export interface DepositStart {
  transferId: string;
  anchor: string;
  /** Where the trader sends the naira. */
  instructions: { bank: string; accountName: string; accountNumber: string; reference: string };
  amountNgn: bigint;
  /** Indicative only: the rate at the moment the bank transfer is confirmed is final. */
  estimatedUsdcStroops: bigint;
  ngnPerUsd: number;
  /** Unix timestamp in seconds when this quote expires. */
  expiresAtSeconds: number;
}

export interface TransferView {
  id: string;
  kind: 'DEPOSIT' | 'WITHDRAW';
  status: TransferStatus;
  amountNgn: bigint | null;
  amountUsdcStroops: bigint | null;
  anchor: string;
}

export interface AnchorWebhookEvent {
  eventId: string;
  transferId: string;
  status: 'COMPLETED';
}

export interface AnchorProvider {
  readonly name: string;
  startDeposit(userId: string, amountNgn: bigint): Promise<DepositStart>;
  transfer(id: string, userId: string): Promise<TransferView | null>;
  handleWebhook?(event: AnchorWebhookEvent): Promise<TransferView>;
}

/** Credits USDC to a wallet. Testnet uses the admin account; mainnet has no implementation on purpose. */
export interface UsdcPayout {
  pay(wallet: string, stroops: bigint): Promise<void>;
}

export const MIN_DEPOSIT_NGN = 1_000n;
export const MAX_DEPOSIT_NGN = 5_000_000n;
export const QUOTE_EXPIRY_SECONDS = 60;

export class AnchorError extends Error {
  constructor(public readonly code: 'AMOUNT_OUT_OF_RANGE' | 'NOT_FOUND' | 'BAD_STATE' | 'FX_UNAVAILABLE' | 'QUOTE_EXPIRED', message: string) {
    super(message);
  }
}

export function validateQuoteExpiry(expiresAtSeconds: number, now: Date): void {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (nowSeconds >= expiresAtSeconds) {
    throw new AnchorError('QUOTE_EXPIRED', `Quote expired at ${new Date(expiresAtSeconds * 1000).toISOString()}`);
  }
}

export function getSecondsUntilExpiry(expiresAtSeconds: number, now: Date): number {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  return Math.max(0, expiresAtSeconds - nowSeconds);
}

/** Fake bank: remembers deposits and "confirms" them on request. For development and tests only. */
export class MockAnchor implements AnchorProvider {
  readonly name = 'mock-anchor';
  constructor(
    private readonly db: PrismaClient,
    private readonly fx: FxProvider,
    private readonly payout: UsdcPayout,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async rate(): Promise<number> {
    try {
      return combineQuotes(await this.fx.quotes(), this.now()).rate;
    } catch {
      throw new AnchorError('FX_UNAVAILABLE', 'Exchange rates are not available right now');
    }
  }

  async startDeposit(userId: string, amountNgn: bigint): Promise<DepositStart> {
    if (amountNgn < MIN_DEPOSIT_NGN || amountNgn > MAX_DEPOSIT_NGN) throw new AnchorError('AMOUNT_OUT_OF_RANGE', `Deposits are between ₦${MIN_DEPOSIT_NGN} and ₦${MAX_DEPOSIT_NGN}`);
    const rate = await this.rate();
    const estimated = ngnToStroops(amountNgn, rate);
    const row = await this.db.$transaction(async (tx) => {
      const transfer = await tx.anchorTransfer.create({
        data: { id: `mock_${this.now().getTime().toString(36)}${Math.random().toString(36).slice(2, 8)}`, userId, kind: 'DEPOSIT', anchor: this.name, anchorTxId: '', amountNgn: amountNgn.toString(), status: 'PENDING' },
      });
      await tx.anchorTransferTransition.create({
        data: { transferId: transfer.id, fromStatus: null, toStatus: 'PENDING', reason: 'deposit.started' },
      });
      return transfer;
    });
    return {
      transferId: row.id, anchor: this.name, amountNgn, estimatedUsdcStroops: estimated, ngnPerUsd: rate,
      instructions: { bank: 'Mock Bank (testing only)', accountName: 'SorobanPool Test Collections', accountNumber: '0000000000', reference: row.id },
      expiresAtSeconds: Math.floor(this.now().getTime() / 1000) + QUOTE_EXPIRY_SECONDS,
    };
  }

  async transfer(id: string, userId: string): Promise<TransferView | null> {
    const t = await this.db.anchorTransfer.findFirst({ where: { id, userId } });
    if (!t) return null;
    return {
      id: t.id, kind: t.kind as 'DEPOSIT', status: t.status as TransferStatus, anchor: t.anchor,
      amountNgn: t.amountNgn ? BigInt(t.amountNgn.toString().split('.')[0]!) : null,
      amountUsdcStroops: t.amountUsdc ? BigInt(Math.round(Number(t.amountUsdc.toString()) * 1e7)) : null,
    };
  }

  /** Simulates the bank confirming the transfer: fixes the final rate, then credits USDC to the user's wallet. Idempotent. */
  async handleWebhook(event: AnchorWebhookEvent): Promise<TransferView> {
    const previous = await this.db.anchorWebhookEvent.findFirst({ where: { anchor: this.name, eventId: event.eventId } });
    if (previous) {
      if (previous.transferId !== event.transferId) throw new AnchorError('BAD_STATE', 'Provider event id was already used for another transfer');
      const transfer = await this.db.anchorTransfer.findUnique({ where: { id: previous.transferId } });
      if (!transfer) throw new Error('Anchor webhook event refers to a missing transfer');
      return (await this.transfer(transfer.id, transfer.userId))!;
    }

    const transfer = await this.db.anchorTransfer.findUnique({ where: { id: event.transferId } });
    if (!transfer || transfer.anchor !== this.name) throw new AnchorError('NOT_FOUND', 'Unknown transfer');
    return this.confirmDeposit(event.transferId, event.eventId);
  }

  async confirmDeposit(id: string, providerEventId?: string): Promise<TransferView> {
    const duplicate = providerEventId
      ? await this.db.anchorWebhookEvent.findFirst({ where: { anchor: this.name, eventId: providerEventId } })
      : null;
    if (duplicate) {
      if (duplicate.transferId !== id) throw new AnchorError('BAD_STATE', 'Provider event id was already used for another transfer');
      const transfer = await this.db.anchorTransfer.findUnique({ where: { id } });
      if (!transfer) throw new Error('Anchor webhook event refers to a missing transfer');
      return (await this.transfer(id, transfer.userId))!;
    }
    const t = await this.db.anchorTransfer.findUnique({ where: { id } });
    if (!t) throw new AnchorError('NOT_FOUND', 'Unknown transfer');
    if (t.anchor !== this.name) throw new AnchorError('BAD_STATE', 'Transfer belongs to another anchor');
    if (t.status === 'COMPLETED') {
      if (providerEventId) await this.recordWebhookEvent(id, providerEventId);
      return (await this.transfer(id, t.userId))!;
    }
    if (t.status !== 'PENDING') throw new AnchorError('BAD_STATE', `Transfer is ${t.status}`);
    const user = await this.db.user.findUniqueOrThrow({ where: { id: t.userId } });
    if (!user.walletAddress) throw new AnchorError('BAD_STATE', 'The user has no wallet to credit');
    const ngn = BigInt(t.amountNgn!.toString().split('.')[0]!);
    const usdc = ngnToStroops(ngn, await this.rate()); // final rate: at payment, not at quote
    // Claim the transition first so a retry or a duplicate callback can never pay twice.
    let claimed: number;
    try {
      claimed = await this.db.$transaction(async (tx) => {
        const result = await tx.anchorTransfer.updateMany({
          where: { id, status: 'PENDING' },
          data: {
            status: 'COMPLETED',
            amountUsdc: (Number(usdc) / 1e7).toFixed(7),
            anchorTxId: providerEventId ? '' : `mock-bank-${id}`,
          },
        });
        if (result.count === 1) {
          await tx.anchorTransferTransition.create({
            data: { transferId: id, fromStatus: 'PENDING', toStatus: 'COMPLETED', reason: 'deposit.confirmed' },
          });
          if (providerEventId) {
            await tx.anchorWebhookEvent.create({ data: { anchor: this.name, eventId: providerEventId, transferId: id } });
          }
        }
        return result.count;
      });
    } catch (error) {
      if (!providerEventId || !(typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002')) throw error;
      const replay = await this.db.anchorWebhookEvent.findFirst({ where: { anchor: this.name, eventId: providerEventId } });
      if (replay?.transferId !== id) throw new AnchorError('BAD_STATE', 'Provider event id was already used for another transfer');
      return (await this.transfer(id, t.userId))!;
    }
    if (claimed === 0) {
      const current = await this.db.anchorTransfer.findUnique({ where: { id } });
      if (current?.status === 'COMPLETED') {
        if (providerEventId) await this.recordWebhookEvent(id, providerEventId);
        return (await this.transfer(id, t.userId))!;
      }
      throw new AnchorError('BAD_STATE', `Transfer is ${current?.status ?? 'missing'}`);
    }
    if (claimed === 1) {
      try {
        await this.payout.pay(user.walletAddress, usdc);
      } catch (error) {
        await this.db.$transaction(async (tx) => {
          const result = await tx.anchorTransfer.updateMany({ where: { id, status: 'COMPLETED' }, data: { status: 'FAILED' } });
          if (result.count === 1) {
            await tx.anchorTransferTransition.create({
              data: { transferId: id, fromStatus: 'COMPLETED', toStatus: 'FAILED', reason: 'payout.failed' },
            });
          }
        });
        throw error;
      }
    }
    return (await this.transfer(id, t.userId))!;
  }

  private async recordWebhookEvent(transferId: string, eventId: string): Promise<void> {
    try {
      await this.db.anchorWebhookEvent.create({ data: { anchor: this.name, eventId, transferId } });
    } catch (error) {
      if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002')) throw error;
      const previous = await this.db.anchorWebhookEvent.findFirst({ where: { anchor: this.name, eventId } });
      if (previous?.transferId !== transferId) throw new AnchorError('BAD_STATE', 'Provider event id was already used for another transfer');
    }
  }
}


/** JSON-safe form of a transfer (stroops and naira as strings, USDC as a decimal). */
export function transferJson(t: TransferView) {
  const usdc = t.amountUsdcStroops;
  return {
    id: t.id, kind: t.kind, status: t.status, anchor: t.anchor, amountNgn: t.amountNgn?.toString() ?? null,
    amountUsdc: usdc === null ? null : `${usdc / 10_000_000n}.${(usdc % 10_000_000n).toString().padStart(7, '0')}`,
  };
}
