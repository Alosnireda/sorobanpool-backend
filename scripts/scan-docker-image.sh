#!/usr/bin/env bash
set -euo pipefail

IMAGE_NAME="${1:-sorobanpool-backend:latest}"
REPORT_PATH="${2:-trivy-report.json}"

trivy image \
  --severity HIGH,CRITICAL \
  --exit-code 1 \
  --ignorefile .trivyignore \
  --format json \
  --output "${REPORT_PATH}" \
  "${IMAGE_NAME}"
