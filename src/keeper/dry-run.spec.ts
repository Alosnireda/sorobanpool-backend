import { describe, expect, it, vi } from 'vitest';
import { runKeeper, type KeeperAction } from './jobs.js';

describe('runKeeper dryRun (#275)', () => {
  it('logs intended actions without calling chain.invoke', async () => {
    const chain = { invoke: vi.fn() };
    const onDryRun = vi.fn();
    const actions: KeeperAction[] = [{ job: 'settle', fn: 'settle', args: [1n] }];

    const res = await runKeeper(chain, actions, undefined, { dryRun: true, onDryRun });
    expect(chain.invoke).not.toHaveBeenCalled();
    expect(onDryRun).toHaveBeenCalledWith(actions[0]);
    expect(res.dryRunSkipped).toBe(1);
    expect(res.ok).toBe(0);
  });
});
