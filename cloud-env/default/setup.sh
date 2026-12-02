# ---------------------------------------------------------------------------
# DEFAULT SETUP: tools only. No secrets, nothing session specific.
# Runs once as root when the environment's container image is built.
# Environment variables are NOT available here; anything that needs them
# lives in startup.sh, which runs at the start of every session.
# ---------------------------------------------------------------------------
export DEBIAN_FRONTEND=noninteractive

# Tailscale (apt repo)
if ! command -v tailscale >/dev/null 2>&1; then
  . /etc/os-release
  if curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/${VERSION_CODENAME}.noarmor.gpg" \
       -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
     && curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/${VERSION_CODENAME}.tailscale-keyring.list" \
       -o /etc/apt/sources.list.d/tailscale.list; then
    apt-get update -qq && apt-get install -y -qq tailscale >/dev/null \
      && log "installed tailscale" || log "WARN: tailscale install failed"
  else
    log "WARN: could not reach pkgs.tailscale.com"
  fi
fi

# SSH client, an nc that speaks SOCKS5 (used by ~/.ssh/config), jq for the hook setup
apt-get install -y -qq --no-install-recommends openssh-client netcat-openbsd jq >/dev/null \
  && log "installed openssh-client, netcat-openbsd, jq" || log "WARN: apt install of ssh/nc/jq failed"

# cloud-bootstrap: start Tailscale in userspace mode. Idempotent.
cat > /usr/local/bin/cloud-bootstrap <<'BOOT'
#!/bin/bash
# Start Tailscale (userspace mode) for this session. Idempotent.
# Usage: cloud-bootstrap            start and wait (up to ~40 s)
#        cloud-bootstrap --bg       start in the background (used by cloud-session start)
#        cloud-bootstrap --status
#        cloud-bootstrap --down     log out and stop tailscaled (used by cloud-session stop)
set -u
LOG=/tmp/cloud-bootstrap.log
SOCK=/run/tailscale-userspace.sock
KEYFILE=/run/cloud-env/ts-authkey
key="${TS_AUTHKEY:-${TAILSCALE_AUTHKEY:-${TAILSCALE_AUTH_KEY:-${TS_AUTH_KEY:-}}}}"

ts() { tailscale --socket="$SOCK" "$@"; }
running() { pgrep -x tailscaled >/dev/null 2>&1 && ts status >/dev/null 2>&1; }

case "${1:-}" in
  --status) ts status; exit $? ;;
  --bg) running && exit 0
        setsid nohup "$0" >>"$LOG" 2>&1 < /dev/null & exit 0 ;;
  --down) ts logout >/dev/null 2>&1; pkill -x tailscaled 2>/dev/null
          rm -f "$KEYFILE" /run/tailscale-userspace; exit 0 ;;
esac

command -v tailscaled >/dev/null || { echo "tailscale not installed"; exit 1; }
[ -n "$key" ] || { echo "no Tailscale auth key in env (TS_AUTHKEY)"; exit 1; }
mkdir -p /run/cloud-env
exec 9>/run/cloud-bootstrap.lock; flock -w 60 9 || exit 1
running && { echo "tailscale already up"; exit 0; }

if ! pgrep -x tailscaled >/dev/null; then
  # Inherits HTTPS_PROXY from the session, which it needs to reach the control plane.
  setsid nohup tailscaled --tun=userspace-networking --state=mem: --socket="$SOCK" \
    --socks5-server=127.0.0.1:1055 --outbound-http-proxy-listen=127.0.0.1:1056 \
    >>/tmp/tailscaled.log 2>&1 < /dev/null &
  for _ in $(seq 20); do [ -S "$SOCK" ] && break; sleep 0.5; done
fi
# Pass the key through a file so it never shows in the process list.
( umask 077; printf %s "$key" > "$KEYFILE" )
sid="${CLAUDE_CODE_REMOTE_SESSION_ID:-$(date +%s)}"
ts up --auth-key="file:$KEYFILE" --advertise-tags="${TS_TAGS:-tag:claude-cloud}" \
  --hostname="claude-cloud-${sid: -6}" --accept-dns=false --timeout=40s \
  && touch /run/tailscale-userspace && echo "tailscale up" \
  || { echo "tailscale up failed; see /tmp/tailscaled.log"; rm -f "$KEYFILE"; exit 1; }
rm -f "$KEYFILE"
BOOT
chmod 755 /usr/local/bin/cloud-bootstrap

# ts-run: route a command's HTTP(S) through Tailscale's SOCKS5 proxy.
# (Tailscale's HTTP proxy on :1056 makes Home Assistant answer 400, so use SOCKS.)
cat > /usr/local/bin/ts-run <<'TSRUN'
#!/bin/bash
# Run a command with HTTP(S) routed through Tailscale, for tailnet hosts such
# as Home Assistant. Public hosts will NOT work inside ts-run.
#   ts-run curl -s -H "Authorization: Bearer $HA_TOKEN" "$HA_URL/api/"
p=socks5h://127.0.0.1:1055
exec env -u NO_PROXY -u no_proxy -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy \
  ALL_PROXY=$p all_proxy=$p "$@"
TSRUN
chmod 755 /usr/local/bin/ts-run

# CLAUDE.md note (replaced on every build so it never piles up)
mkdir -p "$H/.claude"
touch "$H/.claude/CLAUDE.md"
sed -i '/^## Cloud session: home network access$/,/^<!-- end cloud-env -->$/d' "$H/.claude/CLAUDE.md"
cat >> "$H/.claude/CLAUDE.md" <<'MD'
## Cloud session: home network access
- This VM is off the home LAN. 192.168.0.x and `.local` names do not resolve.
- A session start hook (`cloud-session start`) restores SSH keys and skills from env vars and starts
  Tailscale in the background; it takes about 40 s. Check with `cloud-bootstrap --status`; if it is not
  up, run `cloud-bootstrap` (logs: /tmp/cloud-bootstrap.log, /tmp/cloud-session.log).
- SSH to tailnet hosts works directly (`ssh zimaos`); ~/.ssh/config routes through Tailscale's SOCKS5 proxy.
- HTTP to tailnet hosts must go through `ts-run` (SOCKS5), e.g.
  `ts-run curl -H "Authorization: Bearer $HA_TOKEN" "$HA_URL/api/"`. Public hosts do not work inside `ts-run`.
- `HA_URL`, `HA_TOKEN` and `HA_TOKEN_FILE` come from the environment. Never print the token.
- Skills restored from the Mac (smartrf-house-hosts, omada-controller) describe LAN addresses; use the
  Tailscale addresses instead. omada-controller needs the macOS Keychain and does not work here.
<!-- end cloud-env -->
MD
