# ---------------------------------------------------------------------------
# DEFAULT CLEANUP: runs when the session ends. Disconnects and removes the
# secrets that startup.sh wrote to disk. startup.sh puts them back if the
# session is resumed.
# ---------------------------------------------------------------------------

# Leave the tailnet straight away (the node is ephemeral, so it disappears)
/usr/local/bin/cloud-bootstrap --down
log "tailscale logged out"

# Secrets written at startup
[ -n "${HA_TOKEN_FILE:-}" ] && rm -f "$HA_TOKEN_FILE"
for f in "$HOME"/.ssh/*; do
  case "$f" in *.pub|*/config|*/known_hosts) ;; *) [ -f "$f" ] && rm -f "$f" ;; esac
done
log "removed ssh private keys and HA token file"
