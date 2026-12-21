# Evidence upload safety

Evidence uploads require verified content types, malware scanning before download, GPS handling appropriate to evidence class, and authenticated delivery status transitions.

## Video evidence limits

Video evidence (`video/mp4`) is validated against configurable size, duration, and bitrate ceilings (`validateVideoEvidence` in `src/evidence/evidence.ts`):
- `EVIDENCE_VIDEO_MAX_DURATION_SECONDS` (default `120`)
- `EVIDENCE_VIDEO_MAX_BITRATE_BPS` (default `2500000`)
- `EVIDENCE_VIDEO_MAX_BYTES` (default `15728640` / 15 MB)

Video validation fails closed: if the media probe throws or cannot determine a valid positive duration, the upload is rejected with `VIDEO_PROBE_FAILED`.