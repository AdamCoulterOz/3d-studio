# ---------------------------------------------------------------------------
# BAMBULAB CLEANUP EXTRAS: runs when the session ends, before the Default
# cleanup. Removes the signing files and the Azure login.
# ---------------------------------------------------------------------------
d="${BAMBU_SIGNING_DIR:-$HOME/.bambu-signing}"
rm -f "$d/slicer_key.pem" "$d/slicer_cert.pem" "$d/slicer_crl.pem" \
      "${BAMBU_SIGNING_DEVICE_CA_FILE:-$d/device-trust-cas.pem}"
log "removed Bambu signing files"
command -v az >/dev/null && az logout >/dev/null 2>&1 && log "az logged out"
:
