#!/bin/bash
# Headless screenshot of a Slate board — no visible browser window.
# Usage: scripts/snapshot.sh <conversation>/<board> [output.png] [WxH]
set -euo pipefail

BOARD="${1:?usage: snapshot.sh <conv>/<board> [out.png] [WxH]}"
OUT="${2:-/tmp/slate_$(echo "$BOARD" | tr '/' '_')_$(date +%s).png}"
SIZE="${3:-1920,1080}"
SIZE="${SIZE/x/,}"

CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
URL="http://localhost:4747/?fit=1#${BOARD}"

"$CHROME" --headless=new --disable-gpu --hide-scrollbars \
  --window-size="$SIZE" \
  --virtual-time-budget=4000 \
  --screenshot="$OUT" \
  "$URL" 2>/dev/null

echo "$OUT"
