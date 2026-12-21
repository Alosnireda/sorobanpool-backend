export type SponsorshipRejectionReason =
  | 'NOT_ALLOWED'
  | 'CAP_REACHED'
  | 'USER_BUDGET_EXCEEDED'
  | 'UNKNOWN_CONTRACT'
  | 'UNEXPECTED_OPERATIONS';

/** Alert threshold for consecutive/windowed sponsorship rejections per reason. */
export const SPONSORSHIP_REJECTION_ALERT_THRESHOLD = 20;

const rejectionCounts = new Map<SponsorshipRejectionReason, number>();

export function recordSponsorshipRejection(reason: SponsorshipRejectionReason): number {
  const next = (rejectionCounts.get(reason) ?? 0) + 1;
  rejectionCounts.set(reason, next);

  // Never include user identifiers in metric labels or rejection logs.
  console.warn('[sponsorship-rejection]', { reason, count: next });
  if (next >= SPONSORSHIP_REJECTION_ALERT_THRESHOLD) {
    console.error('[sponsorship-rejection-alert]', {
      reason,
      count: next,
      threshold: SPONSORSHIP_REJECTION_ALERT_THRESHOLD,
    });
  }
  return next;
}

export function getSponsorshipRejectionCounts(): Readonly<Record<string, number>> {
  return Object.fromEntries(rejectionCounts.entries());
}
