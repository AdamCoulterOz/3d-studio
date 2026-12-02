# ---------------------------------------------------------------------------
# BAMBULAB STARTUP EXTRAS: runs at the start of every session, after the
# Default startup. Uses (from bambulab.env):
#   BAMBU_SLICER_KEY_PEM_B64, BAMBU_SLICER_CERT_PEM_B64, BAMBU_SLICER_CRL_PEM_B64,
#   BAMBU_DEVICE_TRUST_CAS_PEM_B64, BAMBU_SIGNING_DIR, BAMBU_SIGNING_DEVICE_CA_FILE
#   AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, AZURE_TENANT_ID, AZURE_SUBSCRIPTION_ID
# ---------------------------------------------------------------------------

# Bambu signing files
_bambu_put() { [ -n "$2" ] && printf %s "$2" | base64 -d > "$1.tmp" 2>/dev/null && mv -f "$1.tmp" "$1"; }
if [ -n "${BAMBU_SLICER_KEY_PEM_B64:-}" ]; then
  ( umask 077; d="${BAMBU_SIGNING_DIR:-$HOME/.bambu-signing}"; mkdir -p "$d"
    _bambu_put "$d/slicer_key.pem"  "${BAMBU_SLICER_KEY_PEM_B64:-}"
    _bambu_put "$d/slicer_cert.pem" "${BAMBU_SLICER_CERT_PEM_B64:-}"
    _bambu_put "$d/slicer_crl.pem"  "${BAMBU_SLICER_CRL_PEM_B64:-}"
    _bambu_put "${BAMBU_SIGNING_DEVICE_CA_FILE:-$d/device-trust-cas.pem}" "${BAMBU_DEVICE_TRUST_CAS_PEM_B64:-}" )
  log "wrote Bambu signing files"
else
  log "BAMBU_SLICER_KEY_PEM_B64 not set; no signing files written"
fi

# Azure service principal login, in the background (it takes a few seconds)
if command -v az >/dev/null && [ -n "${AZURE_CLIENT_ID:-}" ] && [ -n "${AZURE_CLIENT_SECRET:-}" ] \
   && [ -n "${AZURE_TENANT_ID:-}" ]; then
  ( az login --service-principal --username "$AZURE_CLIENT_ID" --password "$AZURE_CLIENT_SECRET" \
      --tenant "$AZURE_TENANT_ID" --allow-no-subscriptions --output none \
    && { [ -z "${AZURE_SUBSCRIPTION_ID:-}" ] || az account set --subscription "$AZURE_SUBSCRIPTION_ID" --output none; } \
    && echo "[cloud-session] az: logged in" || echo "[cloud-session] WARN: az login failed"
  ) >>/tmp/cloud-session.log 2>&1 < /dev/null &
  log "az login started in the background"
fi
