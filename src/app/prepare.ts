import { AsyncLocalStorage } from 'node:async_hooks';
import { BadRequestException } from '@nestjs/common';
import type { xdr } from '@stellar/stellar-sdk';
import type { NextFunction, Request, Response } from 'express';
import type { ContractName } from '../chain/deployments.js';
import type { PreparedTx } from '../chain/chain.service.js';
import type { Services } from './services.js';

export async function walletOf(s: Services, userId: string): Promise<string> {
  const u = await s.prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (!u.walletAddress) throw new BadRequestException({ error: 'NO_WALLET', message: 'Bind a wallet first' });
  return u.walletAddress;
}

export interface PreparedAction extends Omit<PreparedTx, 'simulationCache'> {
  contract: ContractName;
  fn: string;
}

/** Response header carrying the pre-flight cache outcome; sent with `bypass` on a request to skip the cache (#264). */
export const SIM_CACHE_HEADER = 'X-Simulation-Cache';

/** Per-request prepare options, read from the query string and headers so every prepare route shares them. */
interface PrepareContext {
  /** `?resources=true`: include the simulated Soroban resource usage in the response (#266). */
  includeResources: boolean;
  /** `X-Simulation-Cache: bypass`: simulate against RPC even if an identical call is cached (#264). */
  bypassCache: boolean;
  res?: Response;
}

const prepareContext = new AsyncLocalStorage<PrepareContext>();

const truthy = (v: unknown): boolean => typeof v === 'string' && ['1', 'true', 'yes'].includes(v.toLowerCase());

export function prepareOptionsFrom(req: Pick<Request, 'query' | 'headers'>): Omit<PrepareContext, 'res'> {
  const header = req.headers[SIM_CACHE_HEADER.toLowerCase()];
  return {
    includeResources: truthy(req.query?.['resources']),
    bypassCache: (Array.isArray(header) ? header[0] : header)?.toLowerCase() === 'bypass',
  };
}

/** Express middleware that makes the prepare options visible to `prepareAction` for the rest of the request. */
export function prepareOptions(req: Request, res: Response, next: NextFunction): void {
  prepareContext.run({ ...prepareOptionsFrom(req), res }, next);
}

/** Runs `fn` with explicit prepare options (tests and non-HTTP callers). */
export function withPrepareOptions<T>(opts: Omit<PrepareContext, 'res'>, fn: () => T): T {
  return prepareContext.run(opts, fn);
}

/**
 * Builds the transaction for one user action; the client signs only the returned auth entries. Simulated
 * resource usage is returned only when the request asked for it with `?resources=true`.
 */
export async function prepareAction(s: Services, contract: ContractName, fn: string, args: xdr.ScVal[]): Promise<PreparedAction> {
  const ctx = prepareContext.getStore();
  const { resources, simulationCache, ...p } = await s.chain.prepareUser(contract, fn, args, { bypassCache: ctx?.bypassCache ?? false });
  if (simulationCache && ctx?.res && !ctx.res.headersSent) ctx.res.setHeader(SIM_CACHE_HEADER, simulationCache);
  return { ...p, ...(ctx?.includeResources && resources ? { resources } : {}), contract, fn };
}
