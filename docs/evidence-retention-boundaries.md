# Evidence retention boundaries

Evidence handling requires per-user and pool limits, server-side checksums, retention safeguards including legal holds, and opt-in channel adapters with bounded delivery behavior.

## Arbiter evidence access logging

Every time an arbiter views dispute evidence (`GET /arbiter/disputes/:id` or `GET /evidence/:id/url`), the backend records:
- An `EvidenceAccessLog` row containing `arbiterId`, `evidenceId`, `disputeId`, and `accessedAt`.
- An `AuditLog` entry with action `evidence.arbiter_view`, visible to admins via `GET /admin/audit`.

`EvidenceAccessLog` retention is aligned with the associated dispute lifecycle: access logs are preserved while a dispute is open or under legal hold and pruned together with dispute evidence once the dispute retention window expires.