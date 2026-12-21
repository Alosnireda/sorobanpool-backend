import { describe, expect, it, vi } from 'vitest';
import { pollTransactionStatus } from './tx-poller.js';

describe('pollTransactionStatus (#270)', () => {
  it('polls with backoff until SUCCESS and persists outcome', async () => {
    const delays: number[] = [];
    const onOutcome = vi.fn();
    const fetchStatus = vi
      .fn()
      .mockResolvedValueOnce({ status: 'PENDING' })
      .mockResolvedValueOnce({ status: 'SUCCESS' });

    const res = await pollTransactionStatus('tx-1', fetchStatus, {
      maxAttempts: 4,
      baseDelayMs: 100,
      backoffFactor: 2,
      sleep: async (ms) => { delays.push(ms); },
      onOutcome,
    });

    expect(res).toEqual({ hash: 'tx-1', status: 'SUCCESS', attempts: 2 });
    expect(delays).toEqual([100]);
    expect(onOutcome).toHaveBeenCalledWith(res);
  });

  it('returns FAILED immediately when chain reports failure', async () => {
    const fetchStatus = vi.fn().mockResolvedValueOnce({ status: 'FAILED', error: 'op_underfunded' });
    const res = await pollTransactionStatus('tx-2', fetchStatus, { sleep: async () => undefined });
    expect(res).toEqual({ hash: 'tx-2', status: 'FAILED', attempts: 1, error: 'op_underfunded' });
  });

  it('returns TIMEOUT after bounded retries', async () => {
    const delays: number[] = [];
    const fetchStatus = vi.fn().mockResolvedValue({ status: 'PENDING' });
    const res = await pollTransactionStatus('tx-3', fetchStatus, {
      maxAttempts: 3,
      baseDelayMs: 50,
      backoffFactor: 2,
      sleep: async (ms) => { delays.push(ms); },
    });
    expect(res).toEqual({ hash: 'tx-3', status: 'TIMEOUT', attempts: 3 });
    expect(delays).toEqual([50, 100]);
  });
});
