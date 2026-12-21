import { describe, expect, it } from 'vitest';
import { KeeperJobStateStore } from './job-state.js';

describe('KeeperJobStateStore (#276)', () => {
  it('stores last start/finish/result and detects stale jobs', () => {
    const store = new KeeperJobStateStore();
    const t0 = new Date('2026-12-20T00:00:00Z');
    const t1 = new Date('2026-12-20T00:01:00Z');

    store.recordStart('settle', t0);
    store.recordFinish('settle', t1, 'ok');

    expect(store.get('settle')).toEqual({
      job: 'settle',
      lastStartedAt: t0,
      lastFinishedAt: t1,
      lastResult: 'ok',
    });
    expect(store.isStale('settle', new Date('2026-12-20T00:02:00Z'), 120_000)).toBe(false);
    expect(store.isStale('settle', new Date('2026-12-20T00:05:00Z'), 120_000)).toBe(true);
  });
});
