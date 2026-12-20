# Evidence upload safety`n`nEvidence uploads require verified content types, malware scanning before download, GPS handling appropriate to evidence class, and authenticated delivery status transitions.

## Resumable Chunked Uploads
- `POST /uploads/resumable/init`: creates a resumable upload session and returns `{ uploadId, offset: 0, totalSize }`.
- `PUT /uploads/resumable/:uploadId/chunk?offset=<n>`: appends a chunk at the exact `receivedBytes` offset; returns `OFFSET_MISMATCH` with `expectedOffset` so dropped mobile uploads can resume cleanly.
- `POST /uploads/resumable/:uploadId/complete`: runs malware scan and verifies the SHA-256 checksum on completion.
