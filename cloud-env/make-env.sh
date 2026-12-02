#!/bin/bash
# Make a new .env for a cloud environment: the old .env plus
#   CLOUD_HOME_TGZ_B64  ~/.ssh and ~/.claude/skills packed as base64 .tar.gz
#   HA_URL, HA_TOKEN_FILE (not secret; they used to be hardcoded in the setup script)
#
#   ./make-env.sh <old.env> <new.env> <home-files-source>
# <home-files-source> is either an old generated setup script that still has
# the embedded PAYLOAD block, or a folder holding .ssh/ and .claude/skills/.
# Prints only variable names, never values.
set -euo pipefail
in=$1 out=$2 src=$3
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/home"
if [ -f "$src" ]; then
  awk '/<<.PAYLOAD.$/{f=1;next} /^PAYLOAD$/{f=0} f' "$src" | base64 -d | tar -xz -C "$tmp/home"
else
  mkdir -p "$tmp/home/.claude"
  cp -R "$src/.ssh" "$tmp/home/.ssh"
  [ -d "$src/.claude/skills" ] && cp -R "$src/.claude/skills" "$tmp/home/.claude/skills"
fi
b64=$(tar -C "$tmp/home" --owner=0 --group=0 -czf - . 2>/dev/null | base64 | tr -d '\n')

{ grep -vE '^(CLOUD_HOME_TGZ_B64|HA_URL|HA_TOKEN_FILE)=' "$in" | sed '/^$/d'
  echo "HA_URL=http://100.101.204.85:8123"
  echo "HA_TOKEN_FILE=/root/.config/smartrf/ha_token"
  echo "CLOUD_HOME_TGZ_B64=$b64"
} > "$out"
chmod 600 "$out"
echo "wrote $out with: $(cut -d= -f1 "$out" | tr '\n' ' ')"
echo "CLOUD_HOME_TGZ_B64 is ${#b64} characters"
