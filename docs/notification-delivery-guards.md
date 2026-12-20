# Notification delivery guards

Dispatcher implementations must honor per-user limits, per-pool debounce windows, preference categories, critical-message bypasses, and template placeholder and length validation.

## Template versioning

Notification templates are versioned (`CURRENT_TEMPLATE_VERSION` and `TEMPLATE_VERSIONS` in `src/notifications/templates.ts`). Every queued `Notification` row stores its `templateVersion` at enqueue time so in-flight or deferred messages continue to render with the template version that was active when they were queued, even after copy updates are deployed.