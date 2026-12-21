export type TxFinalStatus = 'SUCCESS' | 'FAILED' | 'TIMEOUT';

export interface TxPollResult {
  hash: string;
  status: TxFinalStatus;
  attempts: number;
  error?: string;
}

export interface TxPollOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  backoffFactor?: number;
  sleep?: (ms: number) => Promise<void>;
  onOutcome?: (result: TxPollResult) => Promise<void> | void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function pollTransactionStatus(
  hash: string,
  fetchStatus: (txHash: string) => Promise<{ status: 'PENDING' | 'SUCCESS' | 'FAILED'; error?: string }>,
  options: TxPollOptions = {},
): Promise<TxPollResult> {
  const maxAttempts = options.maxAttempts ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const backoffFactor = options.backoffFactor ?? 2;
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetchStatus(hash);
    if (res.status === 'SUCCESS' || res.status === 'FAILED') {
      const outcome: TxPollResult = {
        hash,
        status: res.status,
        attempts: attempt,
        ...(res.error ? { error: res.error } : {}),
      };
      await options.onOutcome?.(outcome);
      return outcome;
    }

    if (attempt < maxAttempts) {
      const delay = baseDelayMs * Math.pow(backoffFactor, attempt - 1);
      await sleep(delay);
    }
  }

  const timeoutOutcome: TxPollResult = {
    hash,
    status: 'TIMEOUT',
    attempts: maxAttempts,
  };
  await options.onOutcome?.(timeoutOutcome);
  return timeoutOutcome;
}
