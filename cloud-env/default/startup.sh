# ---------------------------------------------------------------------------
# DEFAULT STARTUP: runs at the start of every session, with the
# environment's variables available. Sets up files and connections.
# Uses (from the environment's .env):
#   CLOUD_HOME_TGZ_B64  base64 .tar.gz of ~/.ssh and ~/.claude/skills (from make-env.sh)
#   HA_TOKEN, HA_TOKEN_FILE
#   TS_AUTHKEY, TS_TAGS
# ---------------------------------------------------------------------------

# SSH keys, ssh config, known_hosts and Mac skills
if [ -n "${CLOUD_HOME_TGZ_B64:-}" ]; then
  if printf %s "$CLOUD_HOME_TGZ_B64" | base64 -d | tar -xz -C "$HOME" --no-same-owner; then
    chmod 700 "$HOME/.ssh" 2>/dev/null
    chmod 600 "$HOME"/.ssh/* 2>/dev/null
    chmod 644 "$HOME"/.ssh/*.pub 2>/dev/null
    log "restored ssh keys and skills"
  else
    log "WARN: could not unpack CLOUD_HOME_TGZ_B64"
  fi
else
  log "CLOUD_HOME_TGZ_B64 not set; no ssh keys restored"
fi

# Home Assistant token file, for tools that read HA_TOKEN_FILE
if [ -n "${HA_TOKEN:-}" ] && [ -n "${HA_TOKEN_FILE:-}" ]; then
  ( umask 077; mkdir -p "${HA_TOKEN_FILE%/*}"; printf %s "$HA_TOKEN" > "$HA_TOKEN_FILE" )
fi

# Tailscale, in the background so the session is not held up
/usr/local/bin/cloud-bootstrap --bg
log "tailscale starting in the background"
