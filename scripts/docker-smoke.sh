#!/usr/bin/env bash
# Docker smoke check: build, start, prove the main screen and the API answer, then stop.
# Usage: bash scripts/docker-smoke.sh [--keep]   (--keep leaves the stack running)
set -euo pipefail
cd "$(dirname "$0")/.."
KEEP="${1:-}"
cleanup() { if [ "$KEEP" != "--keep" ]; then docker compose down -v >/dev/null 2>&1 || true; fi; }
trap cleanup EXIT

docker compose up --build -d
echo "waiting for http://localhost:3000/demo ..."
for i in $(seq 1 60); do
  code=$(curl -s -o /tmp/khalasi-smoke-demo.html -w '%{http_code}' --max-time 5 http://localhost:3000/demo || true)
  [ "$code" = "200" ] && break
  sleep 2
done
[ "$code" = "200" ] || { echo "FAIL: /demo returned $code"; docker compose logs --tail=40; exit 1; }
grep -q '<title>Khalasi</title>' /tmp/khalasi-smoke-demo.html || { echo "FAIL: /demo is not the Khalasi app"; exit 1; }
echo "ok: /demo serves the console"

api=$(curl -s -o /tmp/khalasi-smoke-api.json -w '%{http_code}' --max-time 10 http://localhost:3000/api/trips)
[ "$api" = "200" ] || { echo "FAIL: /api/trips returned $api"; docker compose logs --tail=40 backend; exit 1; }
grep -q 'trip' /tmp/khalasi-smoke-api.json || { echo "FAIL: /api/trips body unexpected"; exit 1; }
echo "ok: /api/trips answers through the proxy (demo mode, no secrets)"

ts=$(curl -s -o /tmp/khalasi-smoke-ts.json -w '%{http_code}' --max-time 10 -X POST -H 'content-type: application/json' -d '{"trip_id":"trip-demo"}' http://localhost:3000/tools/truck-status)
[ "$ts" = "200" ] || { echo "FAIL: /tools/truck-status returned $ts"; exit 1; }
grep -q '"moving"' /tmp/khalasi-smoke-ts.json || { echo "FAIL: truck-status body unexpected"; exit 1; }
echo "ok: tool endpoint answers (open because TOOL_SECRET is unset)"
echo "SMOKE PASSED"
