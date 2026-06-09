#!/bin/bash
# Double-clickable launcher for the 3D Brain companion (macOS).
# Creates/uses a Python 3.10+ virtualenv, installs deps, builds atlas data on
# first run, then starts the local server and opens the app in your browser.
set -euo pipefail

cd "$(dirname "$0")"                 # companion/
ROOT="$(cd .. && pwd)"               # repo root ("3D Brain")
VENV="$ROOT/.venv"

# --- find a Python >= 3.10 (coord2region requires it) ---
PYBIN=""
for cand in python3.12 python3.11 python3.13 python3.10 python3; do
  if command -v "$cand" >/dev/null 2>&1; then
    ver="$("$cand" -c 'import sys;print("%d.%d"%sys.version_info[:2])' 2>/dev/null || echo 0.0)"
    major="${ver%%.*}"; minor="${ver##*.}"
    if [ "$major" -eq 3 ] && [ "$minor" -ge 10 ]; then PYBIN="$cand"; break; fi
  fi
done
if [ -z "$PYBIN" ]; then
  echo "ERROR: need Python >= 3.10 for coord2region."
  echo "  Install with:  brew install python@3.12"
  exit 1
fi
echo "Using $PYBIN ($("$PYBIN" --version 2>&1))"

# --- virtualenv + deps ---
if [ ! -d "$VENV" ]; then
  echo "Creating virtualenv at $VENV ..."
  "$PYBIN" -m venv "$VENV"
fi
# shellcheck disable=SC1091
source "$VENV/bin/activate"
python -m pip install --quiet --upgrade pip wheel
echo "Installing/updating dependencies (first run downloads a lot)..."
pip install --quiet -r requirements.txt || {
  echo "WARNING: dependency install had problems; the app may run with reduced features."
}

# --- build atlas data on first run ---
if [ -f "$ROOT/data/build_data.py" ] && [ ! -f "$ROOT/data/region_index.json" ]; then
  echo "Building atlas data (first run only; downloads several GB, can take a while)..."
  python "$ROOT/data/build_data.py" || echo "WARNING: data build failed/partial; app will run with whatever built."
fi

# --- run ---
echo
python server.py
