import { createHmac } from 'node:crypto';
import { verifyWebhookSignature } from './webhook-signature.js';

function header(secret: string, timestamp: number, rawBody: Buffer): string {
  const signature = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`), rawBody]))
    .digest('base64url');
  return `t=${timestamp}, s=${signature}`;
}

describe('verifyWebhookSignature', () => {
  const now = 1_771_500_060;
  const rawBody = Buffer.from('{"event":"deposit_completed"}');

  it('accepts a valid signature over the exact raw body', () => {
    expect(verifyWebhookSignature(rawBody, header('current-secret', now, rawBody), ['current-secret'], now, 300)).toBe(true);
    expect(verifyWebhookSignature(rawBody, header('previous-secret', now, rawBody), ['current-secret', 'previous-secret'], now, 300)).toBe(true);
  });

  it('rejects a changed body, malformed header, and timestamps outside the tolerance', () => {
    const signed = header('current-secret', now, rawBody);
    expect(verifyWebhookSignature(Buffer.from(`${rawBody.toString()} `), signed, ['current-secret'], now, 300)).toBe(false);
    expect(verifyWebhookSignature(rawBody, 'bad-signature', ['current-secret'], now, 300)).toBe(false);
    expect(verifyWebhookSignature(rawBody, header('current-secret', now - 301, rawBody), ['current-secret'], now, 300)).toBe(false);
  });
});
