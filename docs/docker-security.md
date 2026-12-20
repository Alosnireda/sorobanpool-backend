# Docker Image Vulnerability Scanning

Use `scripts/scan-docker-image.sh <image> [report-path]` to scan built Docker images with Trivy:

- Fails on `HIGH` and `CRITICAL` severities (`--exit-code 1`).
- Applies `.trivyignore` as the documented allow-list.
- Writes a JSON scan report (`trivy-report.json` by default) suitable for CI artifact upload.
