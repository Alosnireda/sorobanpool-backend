import { describe, expect, it, vi } from 'vitest';
import { dispatchDue } from './dispatcher.js';

describe('dispatchDue skipped status (#286)', () => {
  it('skips notifications for suspended or deleted users without calling sms.send', async () => {
    const update = vi.fn().mockResolvedValue({});
    const sms = { send: vi.fn() };
    const db = {
      notification: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'n1', userId: 'u1', template: 'otp', payload: {}, attempts: 0 },
        ]),
        update,
      },
      user: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: 'u1',
          phone: '+15550000000',
          language: 'en',
          status: 'SUSPENDED',
        }),
      },
    } as unknown as Parameters<typeof dispatchDue>[0];

    const res = await dispatchDue(db, sms, new Date('2026-12-20T00:00:00Z'));
    expect(res.skipped).toBe(1);
    expect(res.sent).toBe(0);
    expect(sms.send).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'n1' },
        data: { status: 'SKIPPED', lastError: 'skipped:suspended' },
      })
    );
  });
});
