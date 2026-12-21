import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { Prisma } from '../generated/prisma/client.js';
import { parseBackfillArgs, replayLedgerRange } from './backfill.js';
import { startTestDb } from '../../test/pg.js';

describe('indexer backfill CLI arguments', () => {
  it('requires an inclusive range and supports dry-run', () => {
    expect(parseBackfillArgs(['--from', '12', '--to=20', '--dry-run'])).toEqual({ from: 12, to: 20, dryRun: true });
    expect(parseBackfillArgs(['--help'])).toBeNull();
    expect(() => parseBackfillArgs(['--from', '20', '--to', '12'])).toThrow(/less than or equal/);
    expect(() => parseBackfillArgs(['--from', '0', '--to', '12'])).toThrow(/positive safe integer/);
    expect(() => parseBackfillArgs(['--from', '12'])).toThrow(/both --from and --to/);
  });
});

describe('ledger-range projection backfill', () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  beforeAll(async () => { db = await startTestDb(); });
  afterAll(async () => { await db.close(); });
  beforeEach(async () => { await db.prisma.chainEvent.deleteMany(); });

  function archivedEvent(id: string, ledger: number) {
    const symbol = (value: string) => xdr.ScVal.scvSymbol(value).toXDR('base64');
    const raw = {
      id, ledger, ledgerClosedAt: new Date(1_760_000_000_000 + ledger * 5000).toISOString(),
      contractId: 'Ccontract', topic: [symbol('group_buy'), symbol('shortfall'), nativeToScVal(1n, { type: 'u64' }).toXDR('base64')],
      value: xdr.ScVal.scvVoid().toXDR('base64'),
    };
    return db.prisma.chainEvent.create({
      data: {
        id, ledger, contract: 'Ccontract', topic: 'shortfall', payload: raw as unknown as Prisma.InputJsonValue,
        closedAt: new Date(raw.ledgerClosedAt),
      },
    });
  }

  it('dry-runs without changing events, then replays only the requested unprocessed range', async () => {
    await archivedEvent('archived-99', 99);
    await archivedEvent('archived-100', 100);
    await db.prisma.indexerCursor.create({ data: { id: 'main', lastLedger: 50 } });
    const logs: string[] = [];

    const preview = await replayLedgerRange(db.prisma, { from: 100, to: 100, dryRun: true }, (line) => logs.push(line));
    expect(preview).toMatchObject({ eligible: 1, applied: 0, dryRun: true });
    expect(logs[0]).toContain('dry-run range=100..100 pending=1');
    expect(await db.prisma.chainEvent.findUniqueOrThrow({ where: { id: 'archived-100' } })).toMatchObject({ processedAt: null });

    const replay = await replayLedgerRange(db.prisma, { from: 100, to: 100, dryRun: false }, (line) => logs.push(line), 1);
    expect(replay).toMatchObject({ eligible: 1, applied: 1, skipped: 0, dryRun: false });
    expect((await db.prisma.chainEvent.findUniqueOrThrow({ where: { id: 'archived-100' } })).processedAt).toBeInstanceOf(Date);
    expect((await db.prisma.chainEvent.findUniqueOrThrow({ where: { id: 'archived-99' } })).processedAt).toBeNull();
    expect((await replayLedgerRange(db.prisma, { from: 100, to: 100, dryRun: false }, () => {})).eligible).toBe(0);
    expect((await db.prisma.indexerCursor.findUniqueOrThrow({ where: { id: 'main' } })).lastLedger).toBe(50);
    expect(logs.some((line) => line.includes('progress range=100..100'))).toBe(true);
  });
});
