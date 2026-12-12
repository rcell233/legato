#!/usr/bin/env bash
# Clean Linux/macOS launcher for Legato CPU Server + Web Frontend (zero GPU required).
#
# Usage:
#   ./tools/start_cpu.sh
#   SCORE_LIB_MUSIC_DIR=/path/to/music SCORE_LIB_DATA_DIR=/path/to/data ./tools/start_cpu.sh
#   GPU_API_URL=https://gpu.example.com GPU_API_KEY=... ./tools/start_cpu.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Load .env from repo root if present (without overriding already-exported vars)
if [[ -f "$PROJECT_ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$PROJECT_ROOT/.env"
  set +a
fi

export PYTHONPATH="$PROJECT_ROOT${PYTHONPATH:+:$PYTHONPATH}"
export SCORE_LIB_DATA_DIR="${SCORE_LIB_DATA_DIR:-$PROJECT_ROOT/data}"
export SCORE_LIB_MUSIC_DIR="${SCORE_LIB_MUSIC_DIR:-$PROJECT_ROOT/music}"
export SCORE_LIB_HOST="${SCORE_LIB_HOST:-127.0.0.1}"
export SCORE_LIB_PORT="${SCORE_LIB_PORT:-8780}"
export SCORE_LIB_GPU_MODE="${SCORE_LIB_GPU_MODE:-auto}"

export HOST="${HOST:-0.0.0.0}"
export PORT="${PORT:-5288}"
export API_TARGET="${API_TARGET:-http://127.0.0.1:${SCORE_LIB_PORT}}"

if [[ -n "${PYTHON_BIN:-}" ]]; then
  PYTHON="$PYTHON_BIN"
elif [[ -x "$PROJECT_ROOT/.venv/bin/python" ]]; then
  PYTHON="$PROJECT_ROOT/.venv/bin/python"
elif [[ -x "$PROJECT_ROOT/venv/bin/python" ]]; then
  PYTHON="$PROJECT_ROOT/venv/bin/python"
else
  PYTHON="$(command -v python3 || command -v python)"
fi

NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
if [[ -z "$NODE_BIN" ]]; then
  echo "[legato] Error: Node.js (>=20) is required to run web/serve-prod.mjs." >&2
  exit 1
fi

mkdir -p "$SCORE_LIB_DATA_DIR" "$SCORE_LIB_MUSIC_DIR"

if [[ ! -f "$PROJECT_ROOT/web/dist/index.html" ]]; then
  echo "[legato] web/dist not found — building frontend..."
  (cd "$PROJECT_ROOT/web" && npm ci --no-audit --no-fund && npm run build)
fi

API_PID=""
WEB_PID=""

cleanup() {
  echo ""
  echo "[legato] Shutting down..."
  [[ -n "$WEB_PID" ]] && kill "$WEB_PID" 2>/dev/null || true
  [[ -n "$API_PID" ]] && kill "$API_PID" 2>/dev/null || true
  wait "$WEB_PID" 2>/dev/null || true
  wait "$API_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

cd "$PROJECT_ROOT"

echo "[legato] Starting CPU backend on http://${SCORE_LIB_HOST}:${SCORE_LIB_PORT} (gpu_mode=${SCORE_LIB_GPU_MODE})..."
"$PYTHON" -m uvicorn backend.app:app \
  --host "$SCORE_LIB_HOST" \
  --port "$SCORE_LIB_PORT" \
  --log-level info &
API_PID=$!

echo "[legato] Starting Web frontend on http://${HOST}:${PORT} -> ${API_TARGET}..."
"$NODE_BIN" "$PROJECT_ROOT/web/serve-prod.mjs" &
WEB_PID=$!

# Exit as soon as either child exits
wait -n "$API_PID" "$WEB_PID" 2>/dev/null || wait "$API_PID" "$WEB_PID"
