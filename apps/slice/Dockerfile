# The Orca runtime base (built from OrcaSlicer's deploy/orca and its CI bundle)
# is kept in lab-app's registry as 3D Printing's orca-base, copied once by
# Home Lab; lab-app passes LABAPP_BASES to every build. This adds the gateway and export files at REF, which serve a TCP port behind
# lab-app's sign-in, and keeps /artifacts as the path agents export to.
# Later: build the base from an upstream OrcaSlicer build (see gateway/README.txt).
ARG LABAPP_BASES
FROM ${LABAPP_BASES}/orca-base:a60b71a
# REPO, REF and DIR say where the gateway files come from: AdamCoulterOz/3d-studio,
# apps/slice/gateway. The live app still takes them from the OrcaSlicer fork's
# deploy/orca until it moves (its app.yaml sets all three).
ARG REPO=AdamCoulterOz/3d-studio
ARG REF
ARG DIR=apps/slice/gateway
USER root
RUN test -n "$REF" && python3 -c 'import sys, urllib.request; [open("/opt/orca-runtime/" + n, "wb").write(urllib.request.urlopen(f"https://raw.githubusercontent.com/{sys.argv[1]}/{sys.argv[2]}/{sys.argv[3]}/{n}", timeout=60).read()) for n in ("gateway.py", "supervisor.py", "export_store.py")]' "$REPO" "$REF" "$DIR" \
 && rm -rf /artifacts && ln -s /data/artifacts /artifacts
USER 10001:10001
