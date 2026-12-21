import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Validates the test vectors published in docs/webhook-security.md.
 *
 * The doc is the source of truth for provider integrators; this test re-derives every signature from the
 * documented algorithm and re-runs the signature, timestamp and replay rules, so the published values cannot
 * drift from the prose. It mirrors the docs-vs-code guard in src/app/rate-limit.spec.ts.
 */

interface Vector {
  id: string;
  provider: string;
  description: string;
  secret: string;
  body: string;
  /** When present, the header signs this body and `body` is the tampered copy delivered on the wire. */
  signOver?: string;
  header: string;
  evaluatedAt: number;
  decision: 'accept' | 'reject';
  reason?: string;
  deliveries?: number;
  secondDeliveryDecision?: 'accept' | 'reject';
  secondDeliveryReason?: string;
}

interface VectorFile {
  algorithm: string;
  macInput: string;
  signatureEncoding: string;
  headerName: string;
  toleranceSeconds: number;
  vectors: Vector[];
}

/** The documented signature: base64url(HMAC-SHA256(secret, `<t>.<raw body>`)). */
function sign(secret: string, timestamp: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('base64url');
}

type RejectReason = 'MALFORMED_SIGNATURE' | 'TIMESTAMP_EXPIRED' | 'SIGNATURE_MISMATCH' | 'DUPLICATE';
type Decision = { ok: true } | { ok: false; reason: RejectReason };

/** The reason a decision was refused, or `undefined` when it was accepted. */
const rejectedBecause = (d: Decision): RejectReason | undefined => (d.ok ? undefined : d.reason);

/** The documented verifier, in the order the doc states: parse, timestamp, signature, then replay. */
function verify(secret: string, header: string, rawBody: string, nowSeconds: number, toleranceSeconds: number, seen: Set<string>): Decision {
  const parsed = /^t=(\d+),\s*s=([A-Za-z0-9_-]+)$/.exec(header);
  if (!parsed) return { ok: false, reason: 'MALFORMED_SIGNATURE' };
  const timestamp = Number(parsed[1]);
  const provided = parsed[2]!;

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return { ok: false, reason: 'TIMESTAMP_EXPIRED' };

  const expected = sign(secret, timestamp, rawBody);
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'SIGNATURE_MISMATCH' };

  const fingerprint = expected; // stable per (secret, timestamp, body); the production key is (provider, event id)
  if (seen.has(fingerprint)) return { ok: false, reason: 'DUPLICATE' };
  seen.add(fingerprint);
  return { ok: true };
}

function loadVectorFile(): VectorFile {
  const docPath = join(process.cwd(), 'docs', 'webhook-security.md');
  const doc = readFileSync(docPath, 'utf8');
  const markers = /<!--\s*webhook-vectors:start\s*-->([\s\S]*?)<!--\s*webhook-vectors:end\s*-->/.exec(doc);
  if (!markers) throw new Error('docs/webhook-security.md is missing the webhook-vectors markers');
  const fenced = /```json\s*\n([\s\S]*?)\n```/.exec(markers[1]!);
  if (!fenced) throw new Error('docs/webhook-security.md is missing the ```json vectors block');
  return JSON.parse(fenced[1]!) as VectorFile;
}

const file = loadVectorFile();

describe('docs/webhook-security.md test vectors', () => {
  it('declares the algorithm the vectors are built on', () => {
    expect(file.algorithm).toBe('HMAC-SHA256');
    expect(file.signatureEncoding).toBe('base64url');
    expect(file.headerName).toBe('X-SorobanPool-Signature');
    expect(file.vectors.length).toBeGreaterThanOrEqual(3);
  });

  it('names every vector uniquely and states a decision', () => {
    const ids = file.vectors.map((v) => v.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const v of file.vectors) expect(['accept', 'reject']).toContain(v.decision);
  });

  for (const v of file.vectors) {
    it(`vector "${v.id}" reproduces its published signature`, () => {
      const parsed = /^t=(\d+),\s*s=([A-Za-z0-9_-]+)$/.exec(v.header);
      expect(parsed, `header of "${v.id}" must match t=…, s=…`).not.toBeNull();
      const signedBody = v.signOver ?? v.body;
      expect(sign(v.secret, Number(parsed![1]), signedBody)).toBe(parsed![2]);
    });

    it(`vector "${v.id}" yields its documented decision`, () => {
      const seen = new Set<string>();
      const first = verify(v.secret, v.header, v.body, v.evaluatedAt, file.toleranceSeconds, seen);
      if (v.decision === 'accept') {
        expect(first, `"${v.id}" should accept`).toEqual({ ok: true });
      } else {
        expect(rejectedBecause(first)).toBe(v.reason);
      }

      if (v.deliveries && v.deliveries > 1) {
        const second = verify(v.secret, v.header, v.body, v.evaluatedAt, file.toleranceSeconds, seen);
        expect(rejectedBecause(second)).toBe(v.secondDeliveryReason);
      }
    });
  }

  it('covers tampering, staleness and replay, so each rule is exercised', () => {
    const reasons = new Set(file.vectors.map((v) => v.reason ?? v.secondDeliveryReason));
    expect(reasons).toContain('SIGNATURE_MISMATCH');
    expect(reasons).toContain('TIMESTAMP_EXPIRED');
    expect(reasons).toContain('DUPLICATE');
  });
});
