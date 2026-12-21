import { createHash } from 'node:crypto';
import type { xdr } from '@stellar/stellar-sdk';

/**
 * Short-lived cache for pre-flight simulations of identical prepare calls (#264). Keys combine the call
 * (contract, function, argument XDR) with a ledger window, so a new window always re-simulates against fresh
 * state; the TTL bounds staleness inside a window. Pending simulations are cached too, so concurrent identical
 * calls share one RPC round trip. A rejected simulation is never cached.
 */
export class SimulationCache<V> {
  private readonly entries = new Map<string, { value: Promise<V>; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly ledgerWindow: number,
    private readonly maxEntries: number,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  get enabled(): boolean {
    return this.ttlMs > 0 && this.maxEntries > 0;
  }

  key(contract: string, fn: string, args: xdr.ScVal[], ledger: number): string {
    const h = createHash('sha256').update(contract).update('\0').update(fn);
    for (const a of args) h.update('\0').update(a.toXDR('base64'));
    return `${h.digest('hex')}:${Math.floor(ledger / Math.max(1, this.ledgerWindow))}`;
  }

  /** Returns the cached value for `key`, or runs `load` and caches it. `hit` is false when `load` ran. */
  async getOrLoad(key: string, load: () => Promise<V>): Promise<{ value: V; hit: boolean }> {
    const now = this.clock();
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > now) return { value: await cached.value, hit: true };
    if (cached) this.entries.delete(key);
    this.evictExpired(now);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const value = load();
    const entry = { value, expiresAt: now + this.ttlMs };
    this.entries.set(key, entry);
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return { value: await value, hit: false };
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  private evictExpired(now: number): void {
    for (const [k, e] of this.entries) if (e.expiresAt <= now) this.entries.delete(k);
  }
}
