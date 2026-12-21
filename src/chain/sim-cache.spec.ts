import { nativeToScVal } from '@stellar/stellar-sdk';
import { SimulationCache } from './sim-cache.js';

describe('SimulationCache (#264)', () => {
  const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });

  it('keys on contract, function, arguments and ledger window', () => {
    const c = new SimulationCache<number>(1000, 5, 10);
    const k = c.key('C1', 'commit', [u32(1)], 100);
    expect(c.key('C1', 'commit', [u32(1)], 104)).toBe(k);
    expect(c.key('C1', 'commit', [u32(1)], 105)).not.toBe(k);
    expect(c.key('C1', 'commit', [u32(2)], 100)).not.toBe(k);
    expect(c.key('C1', 'increase', [u32(1)], 100)).not.toBe(k);
    expect(c.key('C2', 'commit', [u32(1)], 100)).not.toBe(k);
  });

  it('hits within the TTL and misses after it', async () => {
    let now = 0;
    const c = new SimulationCache<number>(1000, 1, 10, () => now);
    let loads = 0;
    const load = async () => ++loads;
    expect(await c.getOrLoad('k', load)).toEqual({ value: 1, hit: false });
    now = 999;
    expect(await c.getOrLoad('k', load)).toEqual({ value: 1, hit: true });
    now = 1000;
    expect(await c.getOrLoad('k', load)).toEqual({ value: 2, hit: false });
  });

  it('shares one pending simulation between concurrent identical calls', async () => {
    const c = new SimulationCache<number>(1000, 1, 10);
    let loads = 0;
    const load = () => new Promise<number>((r) => setTimeout(() => r(++loads), 5));
    const [a, b] = await Promise.all([c.getOrLoad('k', load), c.getOrLoad('k', load)]);
    expect(loads).toBe(1);
    expect([a.hit, b.hit].filter(Boolean)).toHaveLength(1);
  });

  it('does not cache a failed simulation', async () => {
    const c = new SimulationCache<number>(1000, 1, 10);
    await expect(c.getOrLoad('k', async () => { throw new Error('sim failed'); })).rejects.toThrow('sim failed');
    expect(c.size).toBe(0);
    expect(await c.getOrLoad('k', async () => 7)).toEqual({ value: 7, hit: false });
  });

  it('evicts the oldest entry at the size bound', async () => {
    const c = new SimulationCache<string>(1000, 1, 2);
    await c.getOrLoad('a', async () => 'a');
    await c.getOrLoad('b', async () => 'b');
    await c.getOrLoad('c', async () => 'c');
    expect(c.size).toBe(2);
    expect((await c.getOrLoad('a', async () => 'a2')).hit).toBe(false);
  });
});
