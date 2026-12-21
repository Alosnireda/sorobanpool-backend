import { describe, it, expect } from 'vitest';
import { signUnsubscribeToken, verifyUnsubscribeToken } from './dispatcher.js';

describe('unsubscribe token', () => {
  const secret = 'test-secret-key';

  it('signs and verifies non-critical notification tokens', () => {
    const token = signUnsubscribeToken(secret, 'user-1', 'marketing');
    expect(verifyUnsubscribeToken(secret, token)).toEqual({
      userId: 'user-1',
      category: 'marketing',
    });
  });

  it('rejects tampered tokens and critical categories', () => {
    const token = signUnsubscribeToken(secret, 'user-1', 'marketing');
    expect(verifyUnsubscribeToken(secret, `${token}x`)).toBeNull();
    expect(() => signUnsubscribeToken(secret, 'user-1', 'security')).toThrow();
  });
});
