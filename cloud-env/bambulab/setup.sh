# ---------------------------------------------------------------------------
# BAMBULAB SETUP EXTRAS: tools only, on top of the Default setup.
# No secrets. Env vars are NOT available here; the signing files are written
# by bambulab/startup.sh at the start of each session.
# ---------------------------------------------------------------------------
set -o pipefail

OWNER="AdamCoulterOz"
BRANCH="codex/checkpoint-20261121"   # working branch whose test requirements are installed
NODE_MAJOR=24                        # bambu-printer-mcp CI: Node.js 24 on Linux
HA_PY_A=3.13; HA_VER_A=2025.1.1      # ha-bambulab CI matrix
HA_PY_B=3.14; HA_VER_B=2026.10.1

ENV_DIR=/opt/cloud-env
LOG_DIR=$ENV_DIR/logs
STATUS=$ENV_DIR/status
SRC=$ENV_DIR/src
USER_BIN=/root/.local/bin            # ahead of /opt/node22/bin in tool shells
export UV_PYTHON_INSTALL_DIR=/opt/uv-python

mkdir -p "$LOG_DIR" "$SRC" /opt/venvs "$USER_BIN"
: > "$STATUS"

case "$(uname -m)" in
  x86_64)  NODE_ARCH=x64;   DEB_ARCH=amd64 ;;
  aarch64) NODE_ARCH=arm64; DEB_ARCH=arm64 ;;
  *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

step() {
  local name=$1; shift
  if "$@" >>"$LOG_DIR/$name.log" 2>&1; then echo "ok     $name" >>"$STATUS"
  else echo "FAILED $name" >>"$STATUS"; return 1; fi
}

clone_repo() {
  local repo=$1
  rm -rf "${SRC:?}/$repo"
  git clone --quiet --depth 1 --branch "$BRANCH" "https://github.com/$OWNER/$repo.git" "$SRC/$repo" && return 0
  echo "warn   $repo: branch $BRANCH missing, used default branch" >>"$STATUS"
  git clone --quiet --depth 1 "https://github.com/$OWNER/$repo.git" "$SRC/$repo"
}

# --- group A: apt tools (Tailscale already comes from the Default part) ---
install_base_packages() {
  apt-get update -qq &&
  apt-get install -y -qq --no-install-recommends \
    ca-certificates curl gnupg git jq pkg-config openssl gcc libc6-dev python3
}
install_ffmpeg() { command -v ffmpeg >/dev/null && return 0; apt-get install -y -qq --no-install-recommends ffmpeg; }
install_gh()     { command -v gh >/dev/null && return 0; apt-get install -y -qq --no-install-recommends gh; }
install_az() {
  command -v az >/dev/null && return 0
  install -d -m 0755 /etc/apt/keyrings &&
  curl -fsSL https://packages.microsoft.com/keys/microsoft.asc |
    gpg --dearmor --yes -o /etc/apt/keyrings/microsoft.gpg &&
  chmod 0644 /etc/apt/keyrings/microsoft.gpg &&
  echo "deb [arch=$DEB_ARCH signed-by=/etc/apt/keyrings/microsoft.gpg] https://packages.microsoft.com/repos/azure-cli/ noble main" \
    >/etc/apt/sources.list.d/azure-cli.list &&
  apt-get update -qq -o Dir::Etc::sourcelist=sources.list.d/azure-cli.list \
    -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0 &&
  apt-get install -y -qq --no-install-recommends azure-cli
}
group_apt() {
  step base-packages install_base_packages
  step ffmpeg        install_ffmpeg
  step gh            install_gh
  step az            install_az
  return 0
}

# --- group B: Node 24 ---
install_node() {
  local base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x" sums file tmp bin
  tmp=$(mktemp -d) &&
  sums=$(curl -fsSL "$base/SHASUMS256.txt") &&
  file=$(awk -v a="linux-${NODE_ARCH}.tar.gz" '$2 ~ a"$" {print $2}' <<<"$sums") &&
  [ -n "$file" ] &&
  curl -fsSL "$base/$file" -o "$tmp/$file" &&
  (cd "$tmp" && grep " $file\$" <<<"$sums" | sha256sum -c -) &&
  rm -rf "/opt/node${NODE_MAJOR}" && mkdir -p "/opt/node${NODE_MAJOR}" &&
  tar -xzf "$tmp/$file" -C "/opt/node${NODE_MAJOR}" --strip-components=1 &&
  rm -rf "$tmp" || return 1
  for bin in node npm npx corepack; do
    ln -sf "/opt/node${NODE_MAJOR}/bin/$bin" "$USER_BIN/$bin" || return 1
  done
  echo "export PATH=/opt/node${NODE_MAJOR}/bin:\$PATH" >"/etc/profile.d/zz-node${NODE_MAJOR}.sh" &&
  PATH="$USER_BIN:$PATH" node --version | grep -q "^v${NODE_MAJOR}\." &&
  PATH="$USER_BIN:$PATH" npm --version
}
group_node() { step "node${NODE_MAJOR}" install_node; return 0; }

# --- group C: Python / Home Assistant test venvs ---
ensure_uv() { command -v uv >/dev/null && return 0; python3 -m pip install --quiet --break-system-packages uv; }
make_ha_venv() {
  local py=$1 ha=$2 venv=/opt/venvs/ha-py${1/./}
  rm -rf "$venv" &&
  uv venv --quiet --seed --python "$py" "$venv" &&
  "$venv/bin/python" -m pip install --quiet --no-cache-dir --disable-pip-version-check \
    "homeassistant==$ha" -r "$SRC/ha-bambulab/tests/requirements.txt" \
    aiofiles async-upnp-client &&
  "$venv/bin/python" -c 'import homeassistant.const as c, pytest; print(c.__version__)' &&
  printf '#!/bin/sh\nexec %s/bin/python "$@"\n' "$venv" >"/usr/local/bin/ha-py${py/./}" &&
  chmod 0755 "/usr/local/bin/ha-py${py/./}"
}
group_python() {
  step uv ensure_uv || return 0
  step python-interpreters uv python install "$HA_PY_A" "$HA_PY_B" || return 0
  step clone-ha-bambulab clone_repo ha-bambulab || return 0
  step "venv-ha-py${HA_PY_A/./}" make_ha_venv "$HA_PY_A" "$HA_VER_A" & local pid_a=$!
  step "venv-ha-py${HA_PY_B/./}" make_ha_venv "$HA_PY_B" "$HA_VER_B" & local pid_b=$!
  wait "$pid_a" "$pid_b"
  return 0
}

# --- cloud-auth: toolchain/gh/Azure check, run by hand. Tailscale and the Azure
#     login happen in the session start hook (cloud-session start).
install_cloud_auth() {
  cat >/usr/local/bin/cloud-auth <<'CLOUD_AUTH'
#!/usr/bin/env bash
# Report toolchain + gh state and log in to Azure. Prints status only.
set -uo pipefail
rc=0
say() { printf '[cloud-auth] %s\n' "$*"; }
if [ -s /opt/cloud-env/status ] && grep -q '^FAILED' /opt/cloud-env/status; then
  say "setup reported failures:"; grep '^FAILED' /opt/cloud-env/status | sed 's/^/  /'; rc=1
fi
case "$(node --version 2>/dev/null)" in
  v24.*) say "node: $(node --version)" ;;
  *) say "node: $(node --version 2>/dev/null || echo missing), expected v24; use PATH=/opt/node24/bin:\$PATH"; rc=1 ;;
esac
for w in ha-py313 ha-py314; do
  command -v "$w" >/dev/null && say "$w: homeassistant $("$w" -c 'import homeassistant.const as c; print(c.__version__)' 2>/dev/null)" || { say "$w: missing"; rc=1; }
done
login=$(gh api user --jq .login 2>/dev/null) && say "gh: $login" || { say "gh: 'gh api user' failed"; rc=1; }
if [ -n "${AZURE_CLIENT_ID:-}" ] && [ -n "${AZURE_CLIENT_SECRET:-}" ] && [ -n "${AZURE_TENANT_ID:-}" ]; then
  if az login --service-principal --username "$AZURE_CLIENT_ID" --password "$AZURE_CLIENT_SECRET" \
       --tenant "$AZURE_TENANT_ID" --output none 2>/tmp/az-login.err; then
    [ -n "${AZURE_SUBSCRIPTION_ID:-}" ] && { az account set --subscription "$AZURE_SUBSCRIPTION_ID" --output none || rc=1; }
    say "az: logged in; subscription $(az account show --query name -o tsv 2>/dev/null || echo '<none>')"
  else say "az: login failed (see /tmp/az-login.err)"; rc=1; fi
else say "az: Azure vars not all set; skipped"; fi
say "tailscale: $(/usr/local/bin/cloud-bootstrap --status >/dev/null 2>&1 && echo up || echo 'down (run cloud-bootstrap)')"
say "signing files: $(for f in slicer_key.pem slicer_cert.pem slicer_crl.pem device-trust-cas.pem; do [ -s "${BAMBU_SIGNING_DIR:-$HOME/.bambu-signing}/$f" ] || echo -n "$f-EMPTY "; done; echo ok)"
exit $rc
CLOUD_AUTH
  chmod 0755 /usr/local/bin/cloud-auth
}

group_apt & pid_apt=$!
group_node & pid_node=$!
group_python & pid_py=$!
wait "$pid_apt" "$pid_node" "$pid_py"
step cloud-auth-helper install_cloud_auth
rm -rf "$SRC"
chmod -R a+rX /opt/venvs /opt/uv-python "$ENV_DIR" 2>/dev/null
echo "=== bambulab extras summary ==="; cat "$STATUS"

core='node|uv|python-interpreters|venv-|clone-'
if grep -qE "^FAILED ($core)" "$STATUS"; then
  for f in $(grep -E "^FAILED" "$STATUS" | awk '{print $2}'); do
    echo "--- $f ---" >&2; tail -n 40 "$LOG_DIR/$f.log" >&2
  done
  SETUP_FAILED=1   # reported at the very end, after the session hooks are installed
fi
