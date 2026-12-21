import type { Metrics } from './metrics.js';

/** Increment per-channel, per-template notification delivery counter (#285). */
export function recordNotificationDelivery(
  metrics: Metrics | undefined,
  status: 'sent' | 'retried' | 'failed',
  channel: string,
  template: string,
): void {
  metrics?.inc('notification_deliveries_total', { channel, template, status });
}
