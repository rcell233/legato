#!/usr/bin/env bash
# Standalone launcher for the Legato Pure CPU FastAPI backend (zero personal paths).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ -f "$PROJECT_ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$PROJECT_ROOT/.env"
  set +a
fi

export PYTHONPATH="$PROJECT_ROOT${PYTHONPATH:+:$PYTHONPATH}"
export SCORE_LIB_DATA_DIR="${SCORE_LIB_DATA_DIR:-$PROJECT_ROOT/data}"
export SCORE_LIB_MUSIC_DIR="${SCORE_LIB_MUSIC_DIR:-$PROJECT_ROOT/music}"
export SCORE_LIB_HOST="${SCORE_LIB_HOST:-0.0.0.0}"
export SCORE_LIB_PORT="${SCORE_LIB_PORT:-8780}"
export SCORE_LIB_GPU_MODE="${SCORE_LIB_GPU_MODE:-auto}"

if [[ -n "${PYTHON_BIN:-}" ]]; then
  PYTHON="$PYTHON_BIN"
elif [[ -x "$PROJECT_ROOT/.venv/bin/python" ]]; then
  PYTHON="$PROJECT_ROOT/.venv/bin/python"
elif [[ -x "$PROJECT_ROOT/venv/bin/python" ]]; then
  PYTHON="$PROJECT_ROOT/venv/bin/python"
else
  PYTHON="$(command -v python3 || command -v python)"
fi

mkdir -p "$SCORE_LIB_DATA_DIR" "$SCORE_LIB_MUSIC_DIR"

cd "$PROJECT_ROOT"
exec "$PYTHON" -m uvicorn backend.app:app \
  --host "$SCORE_LIB_HOST" \
  --port "$SCORE_LIB_PORT" \
  --log-level info
