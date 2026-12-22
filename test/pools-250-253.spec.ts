import { BadRequestException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { PoolsController } from '../src/app/pools.controller.js';

function makeController(prismaOverrides: Record<string, unknown> = {}) {
  const prisma = {
    pool: {
      findUnique: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
    },
    poolActivity: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    poolSlugRedirect: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    supplierProfile: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    offer: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    commitment: {
      groupBy: vi.fn().mockResolvedValue([]),
    },
    fxQuote: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    user: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    ...prismaOverrides,
  };
  const services = {
    prisma,
    previewCache: {
      get: vi.fn().mockReturnValue(undefined),
      set: vi.fn(),
      evictSlug: vi.fn(),
    },
  };
  return { controller: new PoolsController(services as never), prisma };
}

function makeRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  return {
    headers,
    get statusCode() {
      return statusCode;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    setHeader(name: string, value: string) {
      headers[name] = value;
      return this;
    },
  };
}

describe('PoolsController issues #250-#253', () => {
  describe('#250 GET /pools/:id/history', () => {
    it('returns ordered state transitions with ledger and ISO timestamp', async () => {
      const t1 = new Date('2026-01-01T00:00:00.000Z');
      const t2 = new Date('2026-01-02T00:00:00.000Z');
      const { controller, prisma } = makeController({
        pool: { findUnique: vi.fn().mockResolvedValue({ id: 42n }) },
        poolActivity: {
          findMany: vi.fn().mockResolvedValue([
            { seq: 1, type: 'pool_created', ledger: 100, occurredAt: t1 },
            { seq: 4, type: 'pool_filled', ledger: 120, occurredAt: t2 },
          ]),
        },
      });

      const result = await controller.history('42');
      expect(result).toEqual({
        poolId: '42',
        transitions: [
          { seq: 1, type: 'pool_created', ledger: 100, timestamp: t1.toISOString() },
          { seq: 4, type: 'pool_filled', ledger: 120, timestamp: t2.toISOString() },
        ],
      });
      expect(prisma.poolActivity.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ ledger: 'asc' }, { seq: 'asc' }],
        }),
      );
    });

    it('rejects invalid pool ids and missing pools', async () => {
      const { controller } = makeController({
        pool: { findUnique: vi.fn().mockResolvedValue(null) },
      });
      await expect(controller.history('abc')).rejects.toBeInstanceOf(BadRequestException);
      await expect(controller.history('999')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('#251 GET /pools?supplier=...', () => {
    it('filters by verified supplier display name case-insensitively and returns [] when none match', async () => {
      const { controller, prisma } = makeController();
      const res = makeRes();

      const empty = await controller.list(undefined, res as never, { supplier: 'UnknownCo' });
      expect(empty).toEqual([]);
      expect(prisma.supplierProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { kybStatus: 'VERIFIED', businessName: { contains: 'UnknownCo', mode: 'insensitive' } },
        }),
      );
      expect(prisma.pool.findMany).not.toHaveBeenCalled();
    });
  });

  describe('#252 GET /pools?sort=...', () => {
    it('applies allow-listed sort with id tie-breaker and rejects invalid sort', async () => {
      const { controller, prisma } = makeController();
      const res = makeRes();

      await controller.list(undefined, res as never, { sort: 'ending_soonest' });
      expect(prisma.pool.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ fillDeadline: 'asc' }, { id: 'asc' }] }),
      );

      await controller.list(undefined, res as never, { sort: 'progress' });
      expect(prisma.pool.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ totalUnits: 'desc' }, { id: 'desc' }] }),
      );

      await expect(controller.list(undefined, res as never, { sort: 'invalid_key' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('#253 GET /p/:slug chained redirects', () => {
    it('resolves chained slug redirects with 301 and Location header', async () => {
      const redirectMap: Record<string, string> = {
        'old-slug': 'mid-slug',
        'mid-slug': 'new-slug',
      };
      const { controller } = makeController({
        pool: { findUnique: vi.fn().mockResolvedValue(null) },
        poolSlugRedirect: {
          findUnique: vi.fn().mockImplementation(({ where: { oldSlug } }: { where: { oldSlug: string } }) =>
            redirectMap[oldSlug] ? Promise.resolve({ newSlug: redirectMap[oldSlug] }) : Promise.resolve(null),
          ),
        },
      });
      const res = makeRes();

      const body = await controller.preview('old-slug', res as never);
      expect(res.statusCode).toBe(301);
      expect(res.headers.Location).toBe('/p/new-slug');
      expect(body).toEqual({ redirect: '/p/new-slug', slug: 'new-slug' });
    });

    it('detects redirect cycles and throws NotFoundException', async () => {
      const redirectMap: Record<string, string> = {
        'slug-a': 'slug-b',
        'slug-b': 'slug-a',
      };
      const { controller } = makeController({
        pool: { findUnique: vi.fn().mockResolvedValue(null) },
        poolSlugRedirect: {
          findUnique: vi.fn().mockImplementation(({ where: { oldSlug } }: { where: { oldSlug: string } }) =>
            redirectMap[oldSlug] ? Promise.resolve({ newSlug: redirectMap[oldSlug] }) : Promise.resolve(null),
          ),
        },
      });
      const res = makeRes();

      await expect(controller.preview('slug-a', res as never)).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
