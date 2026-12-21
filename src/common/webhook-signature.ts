import { createHmac, timingSafeEqual } from 'node:crypto';

const HEADER_PATTERN = /^t=(\d+),\s*s=([A-Za-z0-9_-]+)$/;

/** Verifies the shared timestamped HMAC format against the exact request bytes. */
export function verifyWebhookSignature(
  rawBody: Buffer | undefined,
  header: string | undefined,
  secrets: readonly string[],
  nowSeconds: number,
  toleranceSeconds: number,
): boolean {
  if (!rawBody || !header || !secrets.length) return false;
  const match = HEADER_PATTERN.exec(header);
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;

  const received = Buffer.from(match[2]!, 'base64url');
  if (received.length !== 32) return false;
  const payload = Buffer.concat([Buffer.from(`${timestamp}.`), rawBody]);
  return secrets.some((secret) => {
    const expected = createHmac('sha256', secret).update(payload).digest();
    return timingSafeEqual(expected, received);
  });
}
