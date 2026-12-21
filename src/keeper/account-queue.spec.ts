import { describe, expect, it } from 'vitest';
import { AccountTxQueue, KeeperQueueTimeoutError } from './account-queue.js';

describe('AccountTxQueue (#278)', () => {
  it('serializes concurrent submissions per source account and tracks queue depth', async () => {
    const queue = new AccountTxQueue();
    const order: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const p1 = queue.enqueue('GACC1', async () => {
      order.push('start-1');
      await firstGate;
      order.push('end-1');
      return 1;
    });
    const p2 = queue.enqueue('GACC1', async () => {
      order.push('start-2');
      order.push('end-2');
      return 2;
    });

    expect(queue.queueDepth('GACC1')).toBe(2);
    expect(queue.totalQueueDepth()).toBe(2);

    releaseFirst();
    await expect(Promise.all([p1, p2])).resolves.toEqual([1, 2]);
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
    expect(queue.queueDepth('GACC1')).toBe(0);
  });

  it('rejects queued jobs that exceed timeoutMs', async () => {
    const queue = new AccountTxQueue();
    const never = new Promise<void>(() => undefined);
    const p = queue.enqueue('GACC2', () => never, 10);
    await expect(p).rejects.toBeInstanceOf(KeeperQueueTimeoutError);
  });
});
