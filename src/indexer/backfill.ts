import { z } from 'zod';
import type { PrismaClient } from '../generated/prisma/client.js';
import { decodeEvent } from './decode.js';
import { Projector } from './projector.js';
import { PrismaReadStore } from '../persistence/prisma-stores.js';

const storedEventSchema = z.object({
  id: z.string(),
  ledger: z.number().int(),
  ledgerClosedAt: z.string(),
  contractId: z.string(),
  topic: z.array(z.string()),
  value: z.string(),
});

export interface BackfillArgs {
  from: number;
  to: number;
  dryRun: boolean;
}

export interface BackfillResult {
  eligible: number;
  applied: number;
  skipped: number;
  dryRun: boolean;
}

export function parseBackfillArgs(args: string[]): BackfillArgs | null {
  let from: number | undefined;
  let to: number | undefined;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') return null;
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }

    const match = /^--(from|to)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`unknown argument: ${arg}`);
    const value = match[2] ?? args[++i];
    if (!value || value.startsWith('--')) throw new Error(`--${match[1]} requires a ledger number`);
    const ledger = Number(value);
    if (!Number.isSafeInteger(ledger) || ledger < 1) throw new Error(`--${match[1]} must be a positive safe integer`);
    if (match[1] === 'from') from = ledger;
    else to = ledger;
  }

  if (from === undefined || to === undefined) throw new Error('both --from and --to are required');
  if (from > to) throw new Error('--from must be less than or equal to --to');
  return { from, to, dryRun };
}

/** Replays unprocessed archived events in an inclusive ledger range without changing the live cursor. */
export async function replayLedgerRange(
  prisma: PrismaClient,
  args: BackfillArgs,
  log: (line: string) => void = (line) => console.log(line),
  batchSize = 500,
): Promise<BackfillResult> {
  if (!Number.isSafeInteger(args.from) || !Number.isSafeInteger(args.to) || args.from < 1 || args.from > args.to) {
    throw new Error('backfill range must be a valid inclusive range of positive safe integers');
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error('batchSize must be a positive safe integer');
  if (args.dryRun) {
    const eligible = await prisma.chainEvent.count({
      where: { ledger: { gte: args.from, lte: args.to }, processedAt: null },
    });
    log(`[indexer:backfill] dry-run range=${args.from}..${args.to} pending=${eligible}; no events changed`);
    return { eligible, applied: 0, skipped: 0, dryRun: true };
  }
  const projector = new Projector(new PrismaReadStore(prisma));
  let after: { ledger: number; id: string } | undefined;
  let eligible = 0;
  let applied = 0;
  let skipped = 0;

  for (;;) {
    const page = await prisma.chainEvent.findMany({
      where: {
        ledger: { gte: args.from, lte: args.to },
        processedAt: null,
        ...(after ? { OR: [{ ledger: { gt: after.ledger } }, { ledger: after.ledger, id: { gt: after.id } }] } : {}),
      },
      orderBy: [{ ledger: 'asc' }, { id: 'asc' }],
      take: batchSize,
      select: { id: true, ledger: true, payload: true },
    });
    if (!page.length) break;

    for (const row of page) {
      const raw = storedEventSchema.safeParse(row.payload);
      if (!raw.success) throw new Error(`ChainEvent ${row.id} does not contain a valid raw event`);
      const event = decodeEvent(raw.data);
      if (!event) {
        await prisma.chainEvent.updateMany({ where: { id: row.id, processedAt: null }, data: { processedAt: new Date() } });
        skipped++;
      } else if (await projector.apply(event)) {
        applied++;
      } else {
        await prisma.chainEvent.updateMany({ where: { id: row.id, processedAt: null }, data: { processedAt: new Date() } });
        skipped++;
      }
      eligible++;
      after = { ledger: row.ledger, id: row.id };
    }
    log(`[indexer:backfill] progress range=${args.from}..${args.to} scanned=${eligible} applied=${applied} skipped=${skipped}`);
    if (page.length < batchSize) break;
  }

  log(`[indexer:backfill] complete range=${args.from}..${args.to} scanned=${eligible} applied=${applied} skipped=${skipped}`);
  return { eligible, applied, skipped, dryRun: false };
}
