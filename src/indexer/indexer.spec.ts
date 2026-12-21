import { readFileSync } from 'node:fs';
import { nativeToScVal, xdr, Address, Keypair } from '@stellar/stellar-sdk';
import { decodeEvent, diffEventRegistry, EventRegistryMismatch, validateEventRegistry, type RawEvent } from './decode.js';
import { HANDLERS, IGNORED_EVENTS, KNOWN_EVENTS, Projector, repRole } from './projector.js';
import { MemoryReadStore } from './read-model.js';
import { backoffDelay, Indexer, type CursorStore, type EventSink, type IndexerOptions, type RpcPort, type StartLedger } from './indexer.service.js';
import { Metrics } from '../observability/metrics.js';

const events: { contract: string; event: string }[] = JSON.parse(
  readFileSync(new URL('../chain/artifacts/events.json', import.meta.url), 'utf8'),
);

const addr = () => Keypair.random().publicKey();
const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR('base64');
const bytes32 = (b: number) => Buffer.alloc(32, b);
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
const u64 = (n: bigint) => nativeToScVal(n, { type: 'u64' });
const a = (s: string) => new Address(s).toScVal();
const tup = (...v: xdr.ScVal[]) => xdr.ScVal.scvVec(v);

let n = 0;
function raw(contract: string, event: string, key: xdr.ScVal, data: xdr.ScVal, ledger = 100): RawEvent {
  return {
    id: `ev-${++n}`, ledger, ledgerClosedAt: new Date(1_760_000_000_000 + ledger * 5000).toISOString(), contractId: 'C' + contract,
    topic: [sym(contract), sym(event), key.toXDR('base64')], value: data.toXDR('base64'),
  };
}

describe('every documented event is handled', () => {
  it('has a projector handler or an explicit ignore for each event in events.json', () => {
    const missing = events
      .map((e) => `${e.contract}.${e.event}`)
      .filter((name) => !HANDLERS[name] && !IGNORED_EVENTS.has(name));
    expect(missing).toEqual([]);
  });
  it('has no handler for an event the contracts do not emit', () => {
    const known = new Set(events.map((e) => `${e.contract}.${e.event}`));
    // group_buy emits "committed" and "commit_up" through one documented row; both must be known.
    const stale = Object.keys(HANDLERS).filter((k) => !known.has(k));
    expect(stale).toEqual([]);
  });
});

describe('event registry check at startup (#261)', () => {
  it('finds no difference between the vendored artifacts and the decoder registry', () => {
    expect(diffEventRegistry(events, KNOWN_EVENTS)).toEqual({ unknown: [], stale: [] });
  });

  it('reports events the artifacts declare but the decoder does not know, and decoder entries no longer declared', () => {
    const artifacts = [...events, { contract: 'group_buy', event: 'paused' }, { contract: 'rep', event: 'rep_reset' }];
    const known = [...KNOWN_EVENTS].filter((n) => n !== 'bond.deposit');
    expect(diffEventRegistry(artifacts, [...known, 'legacy.gone'])).toEqual({
      unknown: ['bond.deposit', 'group_buy.paused', 'rep.rep_reset'],
      stale: ['legacy.gone'],
    });
  });

  it('warns on unknown events and keeps starting outside strict mode', () => {
    const lines: string[] = [];
    const diff = validateEventRegistry([...events, { contract: 'group_buy', event: 'paused' }], KNOWN_EVENTS, { strict: false, warn: (l) => lines.push(l) });
    expect(diff.unknown).toEqual(['group_buy.paused']);
    expect(lines.map((l) => JSON.parse(l))).toEqual([{ msg: 'event_registry_unknown', events: ['group_buy.paused'], strict: false }]);
  });

  it('fails startup in strict mode when an event is unknown', () => {
    const lines: string[] = [];
    expect(() => validateEventRegistry([...events, { contract: 'group_buy', event: 'paused' }], KNOWN_EVENTS, { strict: true, warn: (l) => lines.push(l) }))
      .toThrow(EventRegistryMismatch);
    expect(lines).toHaveLength(1);
  });

  it('passes silently in strict mode when the registry matches', () => {
    const lines: string[] = [];
    expect(validateEventRegistry(events, KNOWN_EVENTS, { strict: true, warn: (l) => lines.push(l) })).toEqual({ unknown: [], stale: [] });
    expect(lines).toEqual([]);
  });
});

describe('Projector', () => {
  const supplier = addr();
  const organizer = addr();
  const m1 = addr();
  const m2 = addr();

  async function fullLifecycle() {
    const store = new MemoryReadStore();
    const p = new Projector(store);
    const apply = async (r: RawEvent) => p.apply(decodeEvent(r)!);
    const id = u64(1n);
    await apply(raw('group_buy', 'pool_new', id, tup(a(organizer), a(supplier), nativeToScVal(bytes32(7)), nativeToScVal(bytes32(3)))));
    await apply(raw('group_buy', 'committed', id, tup(a(m1), u32(60), i128(600n))));
    await apply(raw('group_buy', 'committed', id, tup(a(m2), u32(60), i128(600n))));
    await apply(raw('group_buy', 'tier_up', id, tup(u32(1), u32(120))));
    await apply(raw('group_buy', 'commit_up', id, tup(a(m1), u32(10), i128(100n))));
    await apply(raw('group_buy', 'filled', id, tup(u32(130), i128(8n))));
    return { store, apply, id };
  }

  it('projects commitments and pool state through to settlement', async () => {
    const { store, apply, id } = await fullLifecycle();
    expect(store.pools.get(1n)).toMatchObject({
      state: 'Filled', totalUnits: 130, finalUnitPrice: 8n, currentTierIdx: 1, escrowBalance: 1300n,
      hubHash: '03'.repeat(32), offerHash: '07'.repeat(32),
    });
    expect(store.pools.get(1n)!.filledAt).toBeInstanceOf(Date);
    expect(store.commitments.get(`1:${m1}`)).toMatchObject({ units: 70, paid: 700n });
    await apply(raw('group_buy', 'accepted', id, a(supplier)));
    await apply(raw('group_buy', 'dispatch', id, xdr.ScVal.scvVoid()));
    await apply(raw('group_buy', 'delivered', id, tup(u32(120), nativeToScVal(bytes32(5)))));
    expect(store.pools.get(1n)).toMatchObject({ state: 'Delivered', receivedUnits: 120, allocationPending: true });
    await apply(raw('group_buy', 'alloc_ok', id, u32(120)));
    expect(store.pools.get(1n)!.allocationPending).toBe(false);
    await apply(raw('group_buy', 'pickup', id, a(m1)));
    expect(store.pools.get(1n)!.pickedUnits).toBe(70);
    await apply(raw('group_buy', 'settled', id, tup(i128(900n), i128(15n), i128(9n))));
    await apply(raw('group_buy', 'refund', id, tup(a(m1), i128(100n))));
    expect(store.pools.get(1n)).toMatchObject({ state: 'Settled', escrowBalance: 1300n - 924n - 100n });
    expect(store.commitments.get(`1:${m1}`)).toMatchObject({ pickedUp: true, refundClaimed: 100n });
  });

  it('is idempotent: replaying an event changes nothing', async () => {
    const { store, apply, id } = await fullLifecycle();
    const dup = raw('group_buy', 'committed', id, tup(a(m2), u32(5), i128(50n)));
    expect(await apply(dup)).toBe(true);
    expect(await apply(dup)).toBe(false);
    expect(store.commitments.get(`1:${m2}`)!.units).toBe(65);
  });

  it('tracks withdrawals, disputes and bonds', async () => {
    const { store, apply, id } = await fullLifecycle();
    await apply(raw('group_buy', 'withdrawn', id, tup(a(m2), i128(600n))));
    expect(store.pools.get(1n)!.totalUnits).toBe(70);
    await apply(raw('disputes', 'd_open', u64(9n), tup(u64(1n), a(m1), i128(80n))));
    expect(store.pools.get(1n)!.frozenAmount).toBe(80n);
    await apply(raw('disputes', 'd_resolve', u64(9n), tup(a(addr()), nativeToScVal(bytes32(4)))));
    expect(store.disputes.get(9n)!.state).toBe('RESOLVED');
    expect(store.pools.get(1n)!.frozenAmount).toBe(0n);
    await apply(raw('bond', 'deposit', a(supplier), i128(500n)));
    await apply(raw('bond', 'slashed', a(supplier), i128(120n)));
    expect(store.bonds.get(supplier)!.total).toBe(380n);
  });

  it('ignores config/registry events without error and rejects unknown ones', async () => {
    const store = new MemoryReadStore();
    const p = new Projector(store);
    expect(await p.apply(decodeEvent(raw('registry', 'user_reg', a(m1), xdr.ScVal.scvVoid()))!)).toBe(false);
    await expect(p.apply(decodeEvent(raw('group_buy', 'brand_new_event', u64(1n), xdr.ScVal.scvVoid()))!)).rejects.toThrow(/no projector handler/);
  });

  it('refuses events for pools it has never seen', async () => {
    const p = new Projector(new MemoryReadStore());
    await expect(p.apply(decodeEvent(raw('group_buy', 'accepted', u64(77n), a(supplier)))!)).rejects.toThrow(/unknown pool/);
  });

  it('counts dispute evidence and closes the SLA timer on timeout (#88)', async () => {
    const { store, apply } = await fullLifecycle();
    await apply(raw('disputes', 'd_open', u64(9n), tup(u64(1n), a(m1), i128(80n))));
    const dispute = () => store.disputes.get(9n)!;
    expect(dispute().evidenceCount).toBe(0);
    await apply(raw('disputes', 'd_evid', u64(9n), tup(a(m1), nativeToScVal(bytes32(1)))));
    await apply(raw('disputes', 'd_evid', u64(9n), tup(a(m2), nativeToScVal(bytes32(2)))));
    expect(dispute().evidenceCount).toBe(2);
    expect(dispute().closedAt).toBeNull();
    const timeout = raw('disputes', 'd_timeout', u64(9n), xdr.ScVal.scvBool(true));
    await apply(timeout);
    expect(dispute().state).toBe('TIMED_OUT');
    expect(dispute().closedAt).toEqual(decodeEvent(timeout)!.closedAt);
    expect(store.pools.get(1n)!.frozenAmount).toBe(0n);
  });

  it('projects bond deposits, partial withdrawals and slashes with requested and actual amounts (#89)', async () => {
    const store = new MemoryReadStore();
    const p = new Projector(store);
    const apply = (r: RawEvent) => p.apply(decodeEvent(r)!);
    await apply(raw('bond', 'deposit', a(supplier), i128(500n), 1));
    await apply(raw('bond', 'deposit', a(supplier), i128(100n), 2));
    await apply(raw('bond', 'withdraw', a(supplier), i128(150n), 3));
    expect(store.bonds.get(supplier)).toMatchObject({ total: 450n, reserved: 0n, lastEventLedger: 3 });
    await apply(raw('bond', 'slashed', a(supplier), tup(i128(300n), i128(200n)), 4));
    expect(store.bonds.get(supplier)).toMatchObject({ total: 250n, slashRequested: 300n, slashActual: 200n });
    // A single amount is capped by the remaining bond, so requested and actual can differ.
    await apply(raw('bond', 'slashed', a(supplier), i128(500n), 5));
    expect(store.bonds.get(supplier)).toMatchObject({ total: 0n, slashRequested: 800n, slashActual: 450n, lastEventLedger: 5 });
  });

  it('projects rep.rep_upd', async () => {
    const store = new MemoryReadStore();
    const p = new Projector(store);
    const apply = async (r: RawEvent) => p.apply(decodeEvent(r)!);
    const subject = addr();
    const ev = raw('rep', 'rep_upd', a(subject), tup(xdr.ScVal.scvSymbol('trader'), u32(0), u32(2)), 120);
    await apply(ev);
    expect(await store.reputationTier(subject, 'Trader')).toEqual({
      subject, role: 'Trader', tier: 2, lastEventLedger: 120, updatedAt: decodeEvent(ev)!.closedAt,
    });
  });

  describe('reputation tier changes (#262)', () => {
    const roleVariant = (r: string) => tup(xdr.ScVal.scvSymbol(r)); // a unit enum variant, as the registry Role is encoded
    const repUpd = (subject: string, role: xdr.ScVal, tier: number, ledger: number) => raw('rep', 'rep_upd', a(subject), tup(role, u32(1), u32(tier)), ledger);

    it('follows successive tier changes for a supplier, up and down', async () => {
      const store = new MemoryReadStore();
      const p = new Projector(store);
      const supplierAddr = addr();
      await p.apply(decodeEvent(repUpd(supplierAddr, roleVariant('Supplier'), 1, 200))!);
      await p.apply(decodeEvent(repUpd(supplierAddr, roleVariant('Supplier'), 3, 210))!);
      expect(await store.reputationTier(supplierAddr, 'Supplier')).toMatchObject({ tier: 3, lastEventLedger: 210 });
      await p.apply(decodeEvent(repUpd(supplierAddr, roleVariant('Supplier'), 2, 220))!);
      expect(await store.reputationTier(supplierAddr, 'Supplier')).toMatchObject({ tier: 2, lastEventLedger: 220 });
    });

    it('is idempotent: re-applying the same event changes nothing', async () => {
      const store = new MemoryReadStore();
      const p = new Projector(store);
      const s = addr();
      const ev = decodeEvent(repUpd(s, roleVariant('Supplier'), 2, 300))!;
      expect(await p.apply(ev)).toBe(true);
      expect(await p.apply(ev)).toBe(false);
      expect(await store.reputationTier(s, 'Supplier')).toMatchObject({ tier: 2, lastEventLedger: 300 });
    });

    it('ignores an older tier event replayed after a newer one', async () => {
      const store = new MemoryReadStore();
      const p = new Projector(store);
      const s = addr();
      await p.apply(decodeEvent(repUpd(s, roleVariant('Supplier'), 3, 410))!);
      await p.apply(decodeEvent(repUpd(s, roleVariant('Supplier'), 1, 400))!); // e.g. a backfill re-reading an earlier ledger
      expect(await store.reputationTier(s, 'Supplier')).toMatchObject({ tier: 3, lastEventLedger: 410 });
    });

    it('keeps tiers per role for the same address', async () => {
      const store = new MemoryReadStore();
      const p = new Projector(store);
      const s = addr();
      await p.apply(decodeEvent(repUpd(s, roleVariant('Supplier'), 2, 500))!);
      await p.apply(decodeEvent(repUpd(s, xdr.ScVal.scvSymbol('trader'), 1, 501))!);
      expect((await store.reputationTier(s, 'Supplier'))?.tier).toBe(2);
      expect((await store.reputationTier(s, 'Trader'))?.tier).toBe(1);
    });

    it('normalises role spellings to the registry form', () => {
      expect(repRole('trader')).toBe('Trader');
      expect(repRole(['Supplier'])).toBe('Supplier');
      expect(repRole('ORGANIZER')).toBe('Organizer');
    });
  });
});

describe('Indexer', () => {
  function harness(opts: { latest: number; oldest?: number; events?: RawEvent[]; cursor?: number; start?: StartLedger; metrics?: Metrics; lagAlert?: number; options?: IndexerOptions }) {
    let cursor = opts.cursor;
    const saved: RawEvent[] = [];
    const rpc: RpcPort = {
      latestLedger: async () => opts.latest,
      oldestLedger: async () => opts.oldest ?? 1,
      getEvents: async (from, to) => (opts.events ?? []).filter((e) => e.ledger >= from && e.ledger <= to),
    };
    const cur: CursorStore = { get: async () => cursor, set: async (l) => void (cursor = l) };
    const sink: EventSink = { saveRaw: async (r) => void saved.push(r) };
    const store = new MemoryReadStore();
    const idx = new Indexer(rpc, cur, sink, new Projector(store), ['Cx'], opts.start ?? 1, 50, undefined, opts.lagAlert, opts.metrics, opts.options);
    return { idx, saved, store, cursor: () => cursor };
  }

  it('stores raw events, projects them, advances the cursor in batches and reports lag', async () => {
    const ev = raw('group_buy', 'pool_new', u64(1n), tup(a(organizer()), a(addr()), nativeToScVal(bytes32(1)), nativeToScVal(bytes32(2))), 40);
    const h = harness({ latest: 70, events: [ev] });
    expect(await h.idx.tick()).toEqual({ processed: 1 }); // ledgers 1..50
    expect(h.saved).toHaveLength(1);
    expect(h.cursor()).toBe(50);
    expect(h.idx.metrics.lag).toBe(20);
    expect(h.idx.shouldAlert).toBe(false); // exactly 20 is still within tolerance
    expect(h.store.pools.has(1n)).toBe(true);
    expect((await h.idx.tick()).processed).toBe(0); // ledgers 51..70, nothing new
    expect(h.cursor()).toBe(70);
    expect(h.idx.metrics.lag).toBe(0);
  });

  it('alerts when lag exceeds 20 ledgers and errors when behind the retention window', async () => {
    const lagging = harness({ latest: 500, cursor: 100 });
    await lagging.idx.tick(); // batch of 50 only
    expect(lagging.idx.metrics.lag).toBe(350);
    expect(lagging.idx.shouldAlert).toBe(true);
    const behind = harness({ latest: 500, cursor: 100, oldest: 300 });
    await expect(behind.idx.tick()).rejects.toThrow(/retention/);
    expect(behind.idx.shouldAlert).toBe(true);
  });

  it('honours the configured lag threshold and exports the gauge (#85)', async () => {
    const m = new Metrics();
    const h = harness({ latest: 120, cursor: 49, metrics: m, lagAlert: 10 });
    await h.idx.tick(); // batch of 50: 49 -> 99, so the lag is 21 ledgers
    expect(h.idx.metrics.lag).toBe(21);
    expect(h.idx.shouldAlert).toBe(true); // above the configured limit of 10
    expect(m.render()).toContain('indexer_lag_ledgers 21');
  });

  it('a fresh install with no explicit start begins just inside the retention window', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ev = raw('group_buy', 'pool_new', u64(1n), tup(a(organizer()), a(addr()), nativeToScVal(bytes32(1)), nativeToScVal(bytes32(2))), 370);
    const h = harness({ latest: 500, oldest: 300, start: 'oldest', events: [ev] });
    expect(await h.idx.tick()).toEqual({ processed: 1 }); // ledgers 360..409: the margin absorbs the window sliding
    expect(h.cursor()).toBe(409);
    expect(h.idx.metrics.behindRetention).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/\(360, oldest 300\)/));
    warn.mockRestore();
  });

  it('starts at the deploy ledger when it is still retained, and near the oldest ledger when it is not', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const retained = harness({ latest: 1000, oldest: 300, start: { from: 600 } });
    await retained.idx.tick();
    expect(retained.cursor()).toBe(649); // 600..649
    const expired = harness({ latest: 1000, oldest: 300, start: { from: 100 } });
    await expired.idx.tick();
    expect(expired.cursor()).toBe(409); // 360..409
    warn.mockRestore();
  });

  it('an explicit start below retention fails instead of silently skipping history', async () => {
    const h = harness({ latest: 400, oldest: 300, start: 100 });
    await expect(h.idx.tick()).rejects.toThrow(/retention/);
    expect(h.cursor()).toBeUndefined();
  });

  function organizer() { return addr(); }

describe('bounded polling, backoff and progress (#87)', () => {
  it('retries errors then data with an exponential delay sequence capped at the maximum', async () => {
    const delays: number[] = [];
    let calls = 0;
    const rpc: RpcPort = {
      latestLedger: async () => 20,
      oldestLedger: async () => 1,
      getEvents: async () => {
        if (++calls <= 3) throw new Error(`rpc ${calls} down`);
        return [];
      },
    };
    let advanced: number | undefined;
    const cur: CursorStore = { get: async () => 0, set: async (l) => void (advanced = l) };
    const sink: EventSink = { saveRaw: async () => {} };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const idx = new Indexer(rpc, cur, sink, new Projector(new MemoryReadStore()), ['Cx'], 1, 10, undefined, undefined, undefined, {
      retries: 4, backoffBaseMs: 100, backoffMaxMs: 250, backoffJitter: 0,
      sleep: async (ms: number) => { delays.push(ms); },
    });
    expect(await idx.tick()).toEqual({ processed: 0 });
    expect(delays).toEqual([100, 200, 250]);
    expect(calls).toBe(4);
    expect(advanced).toBe(10);
    warn.mockRestore();
  });

  it('gives up after the retry budget without advancing the cursor', async () => {
    const rpc: RpcPort = {
      latestLedger: async () => 20, oldestLedger: async () => 1,
      getEvents: async () => { throw new Error('rpc down'); },
    };
    let advanced = false;
    const cur: CursorStore = { get: async () => 0, set: async () => void (advanced = true) };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const idx = new Indexer(rpc, cur, { saveRaw: async () => {} }, new Projector(new MemoryReadStore()), ['Cx'], 1, 10, undefined, undefined, undefined, {
      retries: 2, backoffBaseMs: 10, backoffMaxMs: 10, sleep: async () => {},
    });
    await expect(idx.tick()).rejects.toThrow('rpc down');
    expect(advanced).toBe(false);
    warn.mockRestore();
  });

  it('jitters symmetrically but never above the configured maximum', () => {
    expect(backoffDelay(0, 100, 1000, 0.5, () => 0)).toBe(50);
    expect(backoffDelay(0, 100, 1000, 0.5, () => 0.5)).toBe(100);
    expect(backoffDelay(1, 100, 1000, 0.5, () => 1)).toBe(300);
    expect(backoffDelay(10, 100, 1000, 0.5, () => 1)).toBe(1000);
  });

  it('logs progress only when a batch crosses an N-ledger boundary', async () => {
    const lines: string[] = [];
    const opts: IndexerOptions = { progressEveryLedgers: 100, log: (line) => lines.push(line) };
    const crossing = harness({ latest: 1100, cursor: 950, options: opts });
    await crossing.idx.tick();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/progress 951\.\.1000 processed=0 lag=100/);
    const quiet = harness({ latest: 1010, cursor: 1000, options: opts });
    await quiet.idx.tick();
    expect(lines).toHaveLength(1);
  });
});
});
