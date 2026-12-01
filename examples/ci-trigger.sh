#!/usr/bin/env bash
set -euo pipefail

# Trigger a Preprod deployment via HMAC-SHA256 authenticated HTTPS and stream SSE events.
# Required env:
#   DLI_URL         e.g. https://ops.example.com or http://localhost:3001
#   DLI_API_KEY_ID  e.g. dli_key_...
#   DLI_API_SECRET  e.g. dli_sec_...
#   PROJECT_SLUG    e.g. crm-web
#   IMAGE_REF       e.g. crm-web:preprod
#   BUILD_FROM_WORKSPACE  optional: "true" (default) to build locally from workspace instead of pulling from a registry

DLI_URL="${DLI_URL:-http://localhost:3001}"
GIT_SHA="${GIT_SHA:-$(git rev-parse --short HEAD 2>/dev/null || echo 'manual')}"
BUILD_FROM_WORKSPACE="${BUILD_FROM_WORKSPACE:-true}"
if [ "$BUILD_FROM_WORKSPACE" != "true" ]; then
  BUILD_FROM_WORKSPACE="false"
fi

BODY=$(printf '{"projectSlug":"%s","imageRef":"%s","gitSha":"%s","buildFromWorkspace":%s}' \
  "$PROJECT_SLUG" "$IMAGE_REF" "$GIT_SHA" "$BUILD_FROM_WORKSPACE")

TIMESTAMP=$(date +%s)
NONCE=$(openssl rand -hex 16)
BODY_SHA256=$(printf '%s' "$BODY" | openssl dgst -sha256 | awk '{print $NF}')
CANONICAL=$(printf 'POST\n/api/v1/deployments\n%s\n%s\n%s' "$TIMESTAMP" "$NONCE" "$BODY_SHA256")
SIGNATURE=$(printf '%s' "$CANONICAL" | openssl dgst -sha256 -hmac "$DLI_API_SECRET" | awk '{print $NF}')

echo "Triggering Preprod deployment for $PROJECT_SLUG ($IMAGE_REF) and streaming SSE..."

curl -sS -N -X POST "${DLI_URL}/api/v1/deployments" \
  -H "Content-Type: application/json" \
  -H "Accept: text/event-stream" \
  -H "X-Api-Key-Id: ${DLI_API_KEY_ID}" \
  -H "X-Timestamp: ${TIMESTAMP}" \
  -H "X-Nonce: ${NONCE}" \
  -H "X-Signature: ${SIGNATURE}" \
  -d "$BODY"
