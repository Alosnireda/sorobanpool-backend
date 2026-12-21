export class KeeperQueueTimeoutError extends Error {
  constructor(account: string, timeoutMs: number) {
    super(`Keeper queue wait timed out after ${timeoutMs}ms for account ${account}`);
    this.name = 'KeeperQueueTimeoutError';
  }
}

export class AccountTxQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly depths = new Map<string, number>();

  queueDepth(account: string): number {
    return this.depths.get(account) ?? 0;
  }

  totalQueueDepth(): number {
    let total = 0;
    for (const d of this.depths.values()) total += d;
    return total;
  }

  enqueue<T>(
    account: string,
    task: () => Promise<T>,
    timeoutMs: number = 30_000,
  ): Promise<T> {
    const prev = this.tails.get(account) ?? Promise.resolve();
    this.depths.set(account, this.queueDepth(account) + 1);

    const runPromise = prev.then(
      () => task(),
      () => task(),
    );

    const timed = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new KeeperQueueTimeoutError(account, timeoutMs));
      }, timeoutMs);
      runPromise.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });

    const nextTail = timed
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        const current = this.queueDepth(account);
        if (current <= 1) {
          this.depths.delete(account);
          if (this.tails.get(account) === nextTail) {
            this.tails.delete(account);
          }
        } else {
          this.depths.set(account, current - 1);
        }
      });

    this.tails.set(account, nextTail);
    return timed;
  }
}
