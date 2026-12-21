import { existsSync } from 'node:fs';
import { loadEnv } from '../config/env.js';
import { createPrisma } from '../persistence/prisma-stores.js';
import { parseBackfillArgs, replayLedgerRange } from './backfill.js';

const usage = 'Usage: pnpm indexer:backfill -- --from <ledger> --to <ledger> [--dry-run]';

async function main(): Promise<void> {
  const args = parseBackfillArgs(process.argv.slice(2));
  if (!args) {
    console.log(usage);
    return;
  }

  if (process.env.NODE_ENV !== 'production' && existsSync('.env')) process.loadEnvFile('.env');
  const env = loadEnv();
  const prisma = createPrisma(env.DATABASE_URL, env.DB_POOL_MAX, undefined, env.SLOW_QUERY_THRESHOLD_MS);
  try {
    await replayLedgerRange(prisma, args);
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error(`[indexer:backfill] failed: ${error instanceof Error ? error.message : String(error)}\n${usage}`);
  process.exitCode = 1;
});
