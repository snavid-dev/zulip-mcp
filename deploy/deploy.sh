#!/usr/bin/env bash
# Zero-downtime-ish deploy with automatic rollback.
# Usage: echo "$GHCR_TOKEN" | deploy.sh <image@sha256:digest> <github-user>
set -euo pipefail

IMAGE="${1:?image reference required}"
GH_USER="${2:-}"
DIR="/opt/zulip-mcp"
STATE="$DIR/.current_image"
cd "$DIR"

if [ -n "$GH_USER" ] && [ ! -t 0 ]; then
  docker login ghcr.io -u "$GH_USER" --password-stdin >/dev/null
fi

PREVIOUS="$(cat "$STATE" 2>/dev/null || true)"
echo "Deploying $IMAGE (previous: ${PREVIOUS:-none})"
docker pull "$IMAGE"
ZULIP_MCP_IMAGE="$IMAGE" docker compose up -d --remove-orphans

healthy=false
for _ in $(seq 1 30); do
  status="$(docker inspect -f '{{.State.Health.Status}}' zulip-mcp 2>/dev/null || echo unknown)"
  if [ "$status" = "healthy" ]; then healthy=true; break; fi
  sleep 2
done

if [ "$healthy" = true ]; then
  echo "$IMAGE" > "$STATE"
  docker image prune -f >/dev/null
  echo "Deploy OK"
else
  echo "Health check failed; logs follow" >&2
  docker logs --tail 50 zulip-mcp >&2 || true
  if [ -n "$PREVIOUS" ]; then
    echo "Rolling back to $PREVIOUS" >&2
    ZULIP_MCP_IMAGE="$PREVIOUS" docker compose up -d
  fi
  exit 1
fi
docker logout ghcr.io >/dev/null 2>&1 || true
