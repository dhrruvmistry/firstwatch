#!/usr/bin/env bash
# Wrapper around docker compose for the shop stack. Usage: infra/shop.sh up|down|ps|logs|<any compose args>
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
compose() {
  docker compose --project-name firstwatch --project-directory "$ROOT/shop" \
    --env-file "${FW_ENV_FILE:-$ROOT/shop/.env}" \
    -f "$ROOT/shop/compose.yaml" -f "$ROOT/shop/compose.observability.yaml" \
    -f "$ROOT/infra/compose.firstwatch.yaml" "$@"
}
case "${1:-}" in
  up)   shift; compose up -d "$@" ;;
  down) shift; compose down "$@" ;;
  *)    compose "$@" ;;
esac
