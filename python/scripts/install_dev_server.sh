#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
UNIT_SRC="$REPO_DIR/deploy/sivkit-dev-server.service"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_DST="$UNIT_DIR/sivkit-dev-server.service"

if [[ ! -f "$UNIT_SRC" ]]; then
    echo "Missing unit file: $UNIT_SRC" >&2
    exit 1
fi

if [[ ! -x "$HOME/.local/bin/sivkit-dev-server" ]]; then
    echo "Warning: $HOME/.local/bin/sivkit-dev-server is missing or not executable." >&2
    echo "Install sivkit (or symlink your venv binary to ~/.local/bin/sivkit-dev-server) first." >&2
    exit 1
fi

mkdir -p "$UNIT_DIR"
ln -sfn "$UNIT_SRC" "$UNIT_DST"

systemctl --user daemon-reload
systemctl --user enable sivkit-dev-server.service
systemctl --user restart sivkit-dev-server.service
systemctl --user --no-pager status sivkit-dev-server.service
