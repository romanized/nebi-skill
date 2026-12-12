#!/usr/bin/env bash
# Fixture tests for ocr.py. Run from any folder outside the repo, after deploy and setup.sh.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "$HOME/.agents/nebi/venv/bin/python" "$HERE/test_ocr.py"
