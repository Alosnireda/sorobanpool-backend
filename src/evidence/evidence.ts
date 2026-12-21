import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import sharp from 'sharp';

export const MAX_EVIDENCE_BYTES = 15 * 1024 * 1024;
export const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'application/pdf'] as const;
export const SIGNED_URL_TTL_SECONDS = 300;

/** Supplier KYB document kinds (#131). Stored privately; only the owner and admins can get a read URL. */
export const KYB_DOCUMENT_KINDS = ['KYB_CAC_CERTIFICATE', 'KYB_PROOF_OF_ADDRESS', 'KYB_DIRECTOR_ID'] as const;
export const KYB_ALLOWED_MIME = ['application/pdf', 'image/jpeg', 'image/png'] as const;

export class UploadSizeMismatchError extends Error {
  readonly code = 'UPLOAD_SIZE_MISMATCH' as const;
  constructor(
    readonly declaredBytes: number,
    readonly receivedBytes: number,
  ) {
    super(`declared upload size ${declaredBytes} bytes does not match received ${receivedBytes} bytes`);
    this.name = 'UploadSizeMismatchError';
  }
}

export function assertDeclaredUploadSize(declaredBytes: number | null | undefined, receivedBytes: number): void {
  if (declaredBytes != null && declaredBytes !== receivedBytes) {
    throw new UploadSizeMismatchError(declaredBytes, receivedBytes);
  }
}

export function validateUpload(mime: string, sizeBytes: number): string | null {
  if (!(ALLOWED_MIME as readonly string[]).includes(mime)) return `file type ${mime} is not allowed`;
  if (sizeBytes <= 0 || sizeBytes > MAX_EVIDENCE_BYTES) return `file must be between 1 byte and ${MAX_EVIDENCE_BYTES / 1024 / 1024} MB`;
  return null;
}

export interface VideoLimits {
  maxDurationSeconds: number;
  maxBitrateBps: number;
  maxBytes: number;
}

export const DEFAULT_VIDEO_LIMITS: VideoLimits = {
  maxDurationSeconds: 120,
  maxBitrateBps: 2_500_000,
  maxBytes: MAX_EVIDENCE_BYTES,
};

export function readVideoLimits(env: Record<string, string | undefined> = process.env): VideoLimits {
  const num = (key: string, fallback: number): number => {
    const raw = env[key];
    if (!raw) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    maxDurationSeconds: num('EVIDENCE_VIDEO_MAX_DURATION_SECONDS', DEFAULT_VIDEO_LIMITS.maxDurationSeconds),
    maxBitrateBps: num('EVIDENCE_VIDEO_MAX_BITRATE_BPS', DEFAULT_VIDEO_LIMITS.maxBitrateBps),
    maxBytes: num('EVIDENCE_VIDEO_MAX_BYTES', DEFAULT_VIDEO_LIMITS.maxBytes),
  };
}

export interface VideoProbeResult {
  durationSeconds: number;
  bitrateBps?: number;
}

export type VideoProbeFn = (bytes: Uint8Array) => Promise<VideoProbeResult>;

export type VideoValidationResult =
  | { ok: true; durationSeconds: number; bitrateBps: number }
  | { ok: false; code: 'VIDEO_PROBE_FAILED' | 'VIDEO_LIMIT_EXCEEDED'; message: string };

/** Validate video evidence size, duration, and bitrate; fails closed if probing fails. */
export async function validateVideoEvidence(
  bytes: Uint8Array,
  probe: VideoProbeFn,
  limits: Partial<VideoLimits> = {},
): Promise<VideoValidationResult> {
  const cfg: VideoLimits = { ...DEFAULT_VIDEO_LIMITS, ...limits };
  if (bytes.byteLength <= 0 || bytes.byteLength > cfg.maxBytes) {
    return { ok: false, code: 'VIDEO_LIMIT_EXCEEDED', message: `video exceeds maximum size of ${cfg.maxBytes} bytes` };
  }
  let probed: VideoProbeResult;
  try {
    probed = await probe(bytes);
  } catch {
    return { ok: false, code: 'VIDEO_PROBE_FAILED', message: 'video metadata probe failed' };
  }
  if (!Number.isFinite(probed.durationSeconds) || probed.durationSeconds <= 0) {
    return { ok: false, code: 'VIDEO_PROBE_FAILED', message: 'video duration could not be determined' };
  }
  if (probed.durationSeconds > cfg.maxDurationSeconds) {
    return {
      ok: false,
      code: 'VIDEO_LIMIT_EXCEEDED',
      message: `video duration ${probed.durationSeconds}s exceeds maximum ${cfg.maxDurationSeconds}s`,
    };
  }
  const bitrateBps = probed.bitrateBps ?? Math.round((bytes.byteLength * 8) / probed.durationSeconds);
  if (!Number.isFinite(bitrateBps) || bitrateBps > cfg.maxBitrateBps) {
    return {
      ok: false,
      code: 'VIDEO_LIMIT_EXCEEDED',
      message: `video bitrate ${bitrateBps} bps exceeds maximum ${cfg.maxBitrateBps} bps`,
    };
  }
  return { ok: true, durationSeconds: probed.durationSeconds, bitrateBps };
}

/** sha256 of the stored bytes; the hash goes on-chain, the bytes stay in access-controlled storage. */
export const evidenceHash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Content-addressed object key for deduplicated evidence storage. */
export const contentAddressedKey = (kind: string, sha256: string): string =>
  `${kind.toLowerCase()}/sha256/${sha256}`;

/** Only delete an underlying content-addressed blob when no references remain. */
export const canDeleteContentBlob = (remainingReferences: number): boolean => remainingReferences <= 0;

/** Who may read a piece of evidence: pool participants, the assigned arbiter, and admins. */
export interface EvidenceAccess {
  userId: string;
  roles: string[];
  isPoolParticipant: boolean;
  assignedArbiterFor?: bigint;
  disputeId?: bigint | null;
}

export function canReadEvidence(a: EvidenceAccess): boolean {
  if (a.roles.includes('ADMIN')) return true;
  if (a.isPoolParticipant) return true;
  return a.roles.includes('ARBITER') && a.disputeId != null && a.assignedArbiterFor === a.disputeId;
}

/** HMAC over purpose|key|user|expiry. The purpose (GET/PUT) keeps a read link from ever authorising a write. */
function mac(secret: string, purpose: string, objectKey: string, userId: string, expires: number): string {
  return createHmac('sha256', secret).update(`${purpose}|${objectKey}|${userId}|${expires}`).digest('base64url');
}

export function signParts(secret: string, purpose: 'GET' | 'PUT', objectKey: string, userId: string, now = Date.now()): { e: number; s: string } {
  const e = Math.floor(now / 1000) + SIGNED_URL_TTL_SECONDS;
  return { e, s: mac(secret, purpose, objectKey, userId, e) };
}

/** Short-lived (5 minute) signed URL for local/dev storage; S3 deployments use native presigned URLs instead. */
export function signUrl(secret: string, purpose: 'GET' | 'PUT', objectKey: string, userId: string, now = Date.now()): { url: string; expires: number } {
  const { e, s } = signParts(secret, purpose, objectKey, userId, now);
  const path = purpose === 'PUT' ? '/v1/uploads/put' : '/v1/evidence/file';
  return { url: `${path}?key=${encodeURIComponent(objectKey)}&u=${encodeURIComponent(userId)}&e=${e}&s=${s}`, expires: e };
}

export function verifySignedUrl(secret: string, purpose: 'GET' | 'PUT', p: { key: string; u: string; e: number; s: string }, now = Date.now()): boolean {
  if (!Number.isFinite(p.e) || p.e < Math.floor(now / 1000)) return false;
  const a = Buffer.from(mac(secret, purpose, p.key, p.u, p.e));
  const b = Buffer.from(p.s);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Consumes a single-use signed URL token; returns false if already used. */
export function consumeSingleUseToken(usedTokens: Set<string>, signature: string): boolean {
  if (!signature || usedTokens.has(signature)) return false;
  usedTokens.add(signature);
  return true;
}

/** Public product images: resize to a low-bandwidth WebP and drop all metadata (EXIF GPS included). */
export async function toPublicThumbnail(input: Uint8Array, width = 640): Promise<Buffer> {
  return sharp(input).rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 72 }).toBuffer();
}

/** Widths of the WebP thumbnails made beside each product photo (#104): feeds use 320, detail views 800. */
export const THUMB_WIDTHS = [320, 800] as const;
export type ThumbWidth = (typeof THUMB_WIDTHS)[number];

/** Object key of a thumbnail; it sits next to the original in the public bucket. */
export const thumbKey = (objectKey: string, width: ThumbWidth): string => `${objectKey}@${width}.webp`;
