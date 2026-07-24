#!/bin/bash
# Slate installer — registers the agent skill and installs dependencies.
set -e
SLATE_DIR="$(cd "$(dirname "$0")" && pwd)"
SKILL_DIR="$HOME/.cursor/skills/slate-canvas"

echo "Installing Slate from $SLATE_DIR"
cd "$SLATE_DIR" && npm install --silent

mkdir -p "$SKILL_DIR"
sed "s|SLATE_DIR|$SLATE_DIR|g" "$SLATE_DIR/skill/SKILL.md" > "$SKILL_DIR/SKILL.md"
echo "Skill installed -> $SKILL_DIR/SKILL.md"

echo ""
echo "Start the server:   cd $SLATE_DIR && npm start"
echo "Then open:          http://localhost:4747  (LAN URLs print on startup)"
echo "Your Cursor agents now know how to use it. Enjoy."
