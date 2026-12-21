# Notification delivery guards

Every message is a row in `Notification`, produced by the notifier and delivered over SMS. This page lists the
**categories**, which templates are **critical** (delivered even when a user has muted a category) and how the
dispatcher behaves. The template registry in `src/notifications/templates.ts` (`TEMPLATE_REGISTRY`) is the source of
truth; the table below is checked against it by a test, so the two cannot drift.
See the [notifications-and-maintenance runbook](runbooks/notifications-and-maintenance.md) for how to operate the
dispatcher and [data-retention.md](data-retention.md) for how long rows live.

## Categories

A category is a preference group. A user may mute a category; a **critical** template inside it is still delivered.
A template belongs to exactly one category.

| Category | What it covers | Can a user mute it? |
| --- | --- | --- |
| `money` | Money held and refunds. | no — every template in it is critical |
| `pool` | Pool progress and outcome. | partly — only `price_break` and `deadline_soon` |
| `delivery` | Fulfilment and logistics. | partly — delivery updates, but pickup and confirmation are critical |
| `offer` | A supplier's own offer. | partly — only the expiry warning |
| `dispute` | Disputes. | no — the update is critical |

## Critical flag per template

A template is **critical** when dropping it would leave the user unaware of a change to their money or obligations,
or of an enforcement action; it also covers deadlines that change what they receive. Critical messages **bypass
preferences** — muting a category never suppresses them — but they are **not** exempt from quiet hours (that is a
separate flag). Templates marked quiet-hours exempt are the delivery-day messages that may go out during the
21:00–07:00 WAT window.

| Template | Category | Critical | Quiet hours | Sent when |
| --- | --- | --- | --- | --- |
| `joined` | `money` | yes | no | A member joins a pool and their money is held. |
| `price_break` | `pool` | no | no | The pool reaches a cheaper price tier. |
| `deadline_soon` | `pool` | no | no | An open pool is within 24h of its deadline and below MOQ. |
| `pool_filled` | `pool` | yes | no | The pool fills and the final unit price is set. |
| `pool_expired` | `pool` | yes | no | The pool misses its minimum and refunds are triggered. |
| `supplier_accepted` | `delivery` | no | no | The supplier accepts an offer a pool was built from. |
| `dispatched` | `delivery` | no | yes | Goods leave the supplier. |
| `ready_for_pickup` | `delivery` | yes | yes | Goods reach the hub and can be collected. |
| `confirm_pickup` | `delivery` | yes | no | The member should confirm collection so the supplier is paid. |
| `settled` | `money` | yes | no | The pool completes and the refund is ready. |
| `dispute_update` | `dispute` | yes | no | An arbiter updates a dispute. |
| `offer_expiry_warning` | `offer` | no | no | A supplier's offer is within 48h of expiring. |
| `confirm_window_ending` | `delivery` | yes | no | The confirmation window is about to close and auto-confirm. |
| `offer_taken_down` | `offer` | yes | no | An offer is removed by enforcement. |

## Channel behaviour

SMS is the only channel today (`Notification.channel = 'sms'`); there is no push or email path, so "channel
behaviour" is really "how SMS delivery is throttled and deferred".

| Behaviour | Rule | Applies to |
| --- | --- | --- |
| Rendering | One template, rendered in the user's language (EN or Pidgin), must fit a single 160-character SMS. | all templates |
| Category preference | A muted category is skipped. | non-critical templates only |
| Critical bypass | A critical template is sent even if its category is muted. | `critical: true` templates |
| Quiet hours | 21:00–07:00 WAT defers the message to 07:00 WAT. | all templates except the quiet-hours-exempt ones |
| Quiet-hours exemption | The delivery-day messages go out immediately. | `dispatched`, `ready_for_pickup` |
| Retry | A failed send backs off 2, 4, 8, 16 minutes, then the message is marked `FAILED` after 5 attempts. | all templates |
| Fan-out | One message per recipient per triggering event; replays do not duplicate (per-event dedupe). | all templates |

Two guards are independent and must not be conflated: **critical** controls whether a user can opt out, and
**quiet-hours exempt** controls whether a message may wake someone up. `ready_for_pickup` is both; `joined` is
critical but deferred after 21:00.

## Template versioning

Notification templates are versioned (`CURRENT_TEMPLATE_VERSION` and `TEMPLATE_VERSIONS` in `src/notifications/templates.ts`). Every queued `Notification` row stores its `templateVersion` at enqueue time so in-flight or deferred messages continue to render with the template version that was active when they were queued, even after copy updates are deployed.
