# Provider webhook and callback security

Every external provider this service talks to — a KYC/KYB vendor, the naira anchor, the SMS gateway — can be a
**source of truth about money or identity**. A forged or replayed callback must never move a transfer to
`COMPLETED`, pass a verification, or mark an SMS delivered. This document defines the rules a provider callback
must satisfy, the scheme expected from each provider, and published test vectors an adapter can check itself
against.

The KYC port is called synchronously (`src/verification/provider.ts`). A signed callback route is available for the
in-process `MockAnchor` on non-production networks; licensed-anchor and KYC vendor adapters remain planned. The
per-provider table below distinguishes the live mock path from those planned integrations.

## Scope and threat model

Inbound provider traffic is treated as untrusted. The relevant threats, and where they are answered:

| Threat | Rule |
|---|---|
| **Forgery** — anyone posts a `deposit_completed` | [Signature](#1-signature): verify an HMAC over the exact body before trusting any field |
| **Replay** — a real callback is captured and resent | [Timestamp](#2-timestamp) + [Replay](#3-replay): bounded timestamp and a per-event dedupe |
| **Reordering** / delayed retries | [Timestamp](#2-timestamp): reject events outside the tolerance window |
| **Body tampering** between sign and delivery | [Signature](#1-signature): sign the raw bytes, never a re-serialised body |
| **Secret leakage** | [Secret handling](#secret-handling): `*_REF` indirection, never logged, rotatable |
| **Slow-loris / oversized payloads** | Bounded by `JSON_BODY_LIMIT` (`src/config/env.ts`) and a hard timeout on the route |

Out of scope: outbound calls *to* providers (SEP-1 discovery and SEP-10 auth in `src/anchor/sep1.ts` and
`src/anchor/sep10.ts`, the KYC port calls) — those are the client side and are covered by the resilience policy in
`src/common/resilience.ts`.

## The shared verification contract

Unless a provider mandates its own scheme (see [Migrating provider-native schemes](#migrating-provider-native-schemes)),
inbound callbacks use one scheme, so one verifier serves every provider.

### 1. Signature

- **Algorithm**: `HMAC-SHA256` with a per-provider shared secret.
- **Header**: `X-SorobanPool-Signature: t=<unix-seconds>, s=<signature>`
- **Signed input**: the string `` `${t}.${rawBody}` `` where `rawBody` is the **exact request body bytes** as
  UTF-8 — read from the raw request, not a re-serialised JSON object. (Canonical JSON in
  `src/common/canonical-json.ts` is for out-of-band hashing, not for this check.)
- **Signature encoding**: `base64url` (no padding), matching the existing HMAC helpers in
  `src/evidence/evidence.ts`.
- **Comparison**: constant-time (`crypto.timingSafeEqual`), and compare equal-length buffers only.

A request with a missing, malformed or mismatched signature is rejected with `401`. No field from the body is read
before the signature passes.

### 2. Timestamp

- The `t` parameter is **Unix seconds** and is part of the signed input, so it cannot be altered.
- Reject when `|now - t| > tolerance`. Both directions are bounded: a stale callback (retry storm, replayed capture)
  and a far-future timestamp are refused with `401 TIMESTAMP_EXPIRED`.
- Tolerance is configurable through `WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS` (default `300`). Keep it small: it is the
  replay window an attacker gets before the dedupe in the next section catches a repeat.

### 3. Replay

Two independent layers, both required:

1. **Event dedupe (transport).** Extract the provider's event id — the `id`/`event_id` field, or an `X-Event-Id`
   header — and keep a seen-set keyed by `(provider, eventId)` for at least `2 × tolerance`. A repeat is answered
   `200` with the earlier transfer result so the provider stops retrying, but **no side effect runs again**.
2. **Idempotent handler (application).** Even without the dedupe, the handler must be safe to run twice. The
   existing precedent is `MockAnchor.confirmDeposit` (`src/anchor/anchor.ts`), which *claims the transition first*
   — `updateMany({ where: { status: 'PENDING' } })` — so "a retry or a duplicate callback can never pay twice".
   A callback that credits USDC or moves a transfer to `COMPLETED` must follow the same claim-then-act shape.

### Response and failure behaviour

- `200` for a verified event, including one already seen.
- `401` for signature or timestamp failures; the body is `{ error, message }` (`docs/errors.md`) and never echoes
  the secret or the computed signature.
- The anchor callback uses the same generic `401` for an invalid signature and a signed event that does not match
  an anchor transfer, avoiding a transfer-existence oracle.
- `404`/`501` behaviour is unchanged: an unknown provider is **fail-closed** (rejected), never "skip verification".
- Never render a different response for a wrong signature vs. a fake event: keep it constant so the endpoint is not
  an oracle.

### Secret handling

- Secrets are resolved through `SecretCache` / `resolveSecret` (`src/config/secrets.ts`) from a `*_REF` value:
  `env:NAME`, `file:/path` (production) or `literal:` (dev/test only, refused in production). They are never read
  from a raw env var directly and never logged.
- Support a `*_PREVIOUS` companion during rotation (the same pattern as `JWT_SECRET_PREVIOUS`): verify against the
  current secret, and fall back to the previous one for the length of one tolerance window. Rotate the secret with
  `SecretCache.reload()` (also triggered by `SIGHUP`).

### Migrating provider-native schemes

When a provider dictates its own signing (for example an anchor that sends `X-Stellar-Signature: t=…, s=…`, or a
vendor that signs with an API key), write a thin adapter that **normalises to this contract** and then calls the
single shared verifier. Do not fork the verification logic per provider: parse the native header, map it onto
`{ secret, timestamp, rawBody, providedSignature }`, and reuse the same timestamp, timing-safe compare and replay
code. Any deviation (a different encoding, a signature over a header-based string) must be documented in the
per-provider table and covered by its own vector.

## Per-provider table

`Status` is `live` (implemented today), `dev-only` (exists but never on mainnet) or `planned` (adapter not written).
The `planned` rows state the expectation, not an existing route.

| Provider | Direction | Endpoint (this service) | Scheme | Signature header | Timestamp | Replay guard | Secret (`*_REF`) | Status |
|---|---|---|---|---|---|---|---|---|
| KYC/KYB sandbox (`sandbox`) | none — synchronous pull | — (in-process port call) | n/a | — | — | n/a | `KYC_API_KEY_REF` (outbound) | live |
| KYC/KYB vendor (Smile ID / Dojah / Prembly) | inbound callback | `POST /v1/kyc/callback/:provider` | provider-native, normalised to the shared contract | vendor-specific header | vendor-specific field, mapped to `t` | dedupe on `providerRef` + event id; upsert `VerificationRecord` | `KYC_WEBHOOK_SECRET_REF` (+ `_PREVIOUS`) | planned |
| Mock anchor (`mock-anchor`) | inbound callback | `POST /v1/anchor/webhook` | shared contract | `X-SorobanPool-Signature` | `t=…` | unique `(anchor, eventId)` plus claim-first `PENDING → COMPLETED` | `ANCHOR_WEBHOOK_SECRET_REF` and optional `ANCHOR_WEBHOOK_SECRET_PREVIOUS_REF` | dev-only |
| Licensed naira anchor (SEP-24 / SEP-6) | inbound callback | `POST /v1/anchor/webhook` | shared contract; normalise provider-native headers if needed | `X-SorobanPool-Signature` | `t=…` | unique provider event id plus claim-first state machine | `ANCHOR_WEBHOOK_SECRET_REF` (+ previous ref) | planned |
| SMS gateway (delivery receipt) | inbound receipt | `POST /v1/sms/receipt` | shared contract | `X-SorobanPool-Signature` | `t=…` | dedupe on provider message id | `SMS_WEBHOOK_SECRET_REF` (+ `_PREVIOUS`) | planned |

`ANCHOR_WEBHOOK_SECRET_REF`, `ANCHOR_WEBHOOK_SECRET_PREVIOUS_REF`, and
`WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS` are configured in `src/config/env.ts` and documented in
`docs/configuration.md`.

## Test vectors

The block below is machine-readable: a companion test (`src/verification/webhook-security.spec.ts`) parses it and
re-derives every signature from the documented algorithm, so the published values cannot drift from the rules
above. The vectors use throwaway secrets; never reuse them.

<!-- webhook-vectors:start -->

```json
{
  "algorithm": "HMAC-SHA256",
  "macInput": "<timestamp>.<raw body>",
  "signatureEncoding": "base64url",
  "headerName": "X-SorobanPool-Signature",
  "toleranceSeconds": 300,
  "vectors": [
    {
      "id": "anchor-valid",
      "provider": "anchor",
      "description": "A well-formed deposit callback inside the tolerance window is accepted.",
      "secret": "whsec_anchor_test_000000000000000000000000",
      "body": "{\"event\":\"deposit_completed\",\"status\":\"COMPLETED\",\"transferId\":\"mock_1abc\"}",
      "header": "t=1771500000, s=0nGaTx3dl9jfIvSQ_Fde9-X8Vdp4VwE8J4GfNQsR8gI",
      "evaluatedAt": 1771500060,
      "decision": "accept"
    },
    {
      "id": "anchor-callback-valid",
      "provider": "anchor",
      "description": "A signed mock-anchor completion event inside the timestamp window is accepted.",
      "secret": "whsec_anchor_test_000000000000000000000000",
      "body": "{\"event\":\"deposit_completed\",\"eventId\":\"evt_anchor_01\",\"status\":\"COMPLETED\",\"transferId\":\"mock_1abc\"}",
      "header": "t=1771500000, s=MVDAWKM7lkSrqSXDKQh4bm2-8G5zk0RGztLCiSTxQvE",
      "evaluatedAt": 1771500060,
      "decision": "accept"
    },
    {
      "id": "kyc-valid",
      "provider": "kyc",
      "description": "The same scheme works for a KYC callback with a different provider secret.",
      "secret": "whsec_kyc_test_11111111111111111111111111",
      "body": "{\"event\":\"verification_completed\",\"kind\":\"KYC\",\"providerRef\":\"sbx_bvn_0123456789abcdef\",\"status\":\"PASSED\"}",
      "header": "t=1771500120, s=_LYTHeeHLaWGtrPTgM_x9wfTZ3e8ZnY-v5vxzYjgX4c",
      "evaluatedAt": 1771500120,
      "decision": "accept"
    },
    {
      "id": "timestamp-expired",
      "provider": "anchor",
      "description": "A correctly signed event delivered an hour late is refused on the timestamp alone.",
      "secret": "whsec_anchor_test_000000000000000000000000",
      "body": "{\"event\":\"deposit_completed\",\"status\":\"COMPLETED\",\"transferId\":\"mock_1abc\"}",
      "header": "t=1771500000, s=0nGaTx3dl9jfIvSQ_Fde9-X8Vdp4VwE8J4GfNQsR8gI",
      "evaluatedAt": 1771503600,
      "decision": "reject",
      "reason": "TIMESTAMP_EXPIRED"
    },
    {
      "id": "tampered-body",
      "provider": "anchor",
      "description": "A valid signature over the original body does not cover a body changed in transit.",
      "secret": "whsec_anchor_test_000000000000000000000000",
      "signOver": "{\"event\":\"deposit_completed\",\"status\":\"COMPLETED\",\"transferId\":\"mock_1abc\"}",
      "body": "{\"event\":\"deposit_completed\",\"status\":\"COMPLETED\",\"transferId\":\"mock_9xyz\"}",
      "header": "t=1771500000, s=0nGaTx3dl9jfIvSQ_Fde9-X8Vdp4VwE8J4GfNQsR8gI",
      "evaluatedAt": 1771500000,
      "decision": "reject",
      "reason": "SIGNATURE_MISMATCH"
    },
    {
      "id": "replay",
      "provider": "kyc",
      "description": "An identical callback delivered twice is accepted once and then refused as a duplicate.",
      "secret": "whsec_kyc_test_11111111111111111111111111",
      "body": "{\"event\":\"verification_completed\",\"kind\":\"KYC\",\"providerRef\":\"sbx_bvn_0123456789abcdef\",\"status\":\"PASSED\"}",
      "header": "t=1771500120, s=_LYTHeeHLaWGtrPTgM_x9wfTZ3e8ZnY-v5vxzYjgX4c",
      "evaluatedAt": 1771500120,
      "deliveries": 2,
      "decision": "accept",
      "secondDeliveryDecision": "reject",
      "secondDeliveryReason": "DUPLICATE"
    }
  ]
}
```

<!-- webhook-vectors:end -->

If a provider changes its encoding, add a vector here rather than editing an existing one, so the history of the
contract stays visible.

## Implementation checklist

For any new inbound callback route:

- [ ] Read the raw body (e.g. an `express.json({ verify })` hook) and verify `X-SorobanPool-Signature` **before**
      parsing fields, using a constant-time compare.
- [ ] Enforce `WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS` in both directions.
- [ ] Dedupe by `(provider, eventId)` **and** make the handler idempotent by claiming the state transition first.
- [ ] Resolve the secret through `SecretCache` from a `*_REF`, support a `*_PREVIOUS` during rotation, and never log
      the secret or the signature.
- [ ] Fail closed: unknown provider, missing secret or unparsable header → reject, never skip.
- [ ] Answer already-processed events with `200` and the earlier result so the provider stops retrying.
- [ ] Keep the body within `JSON_BODY_LIMIT`; put a timeout on the route.
- [ ] Add the provider's row to the [per-provider table](#per-provider-table) and a vector to the
      [test vectors](#test-vectors) block.

## References

- Verification provider port: `src/verification/provider.ts`, [ADR 0006](decisions/0006-verification-provider-port.md)
- Shared callback verifier: `src/common/webhook-signature.ts`
- Raw-body capture: `src/app/http-setup.ts`
- Naira anchor port and idempotent confirmation: `src/anchor/anchor.ts`, [ADR 0005](decisions/0005-naira-rails-mock-anchor.md)
- Secret resolution: `src/config/secrets.ts`
- HMAC + constant-time compare precedent: `src/evidence/evidence.ts`
- Outbound anchor discovery and auth: `src/anchor/sep1.ts`, `src/anchor/sep10.ts`
- Companion test: `src/verification/webhook-security.spec.ts`
