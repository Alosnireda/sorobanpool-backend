# Notification Delivery Metrics (#285)

Counter: `notification_deliveries_total{channel, template, status}` where `status` is `sent`, `retried`, or `failed`.

## Dashboard Queries (PromQL)

- **Delivery rate by channel:**
  `sum by (channel, status) (rate(notification_deliveries_total[5m]))`
- **Failure ratio by channel & template:**
  `sum by (channel, template) (rate(notification_deliveries_total{status="failed"}[15m])) / sum by (channel, template) (rate(notification_deliveries_total[15m]))`
