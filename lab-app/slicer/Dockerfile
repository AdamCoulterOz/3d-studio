# The Orca runtime base (built from OrcaSlicer's deploy/orca and its CI bundle)
# is kept in lab-app's registry as 3D Printing's orca-base, copied once by
# Home Lab; lab-app passes LABAPP_BASES to every build. This adds the gateway and export files at REF, which serve a TCP port behind
# lab-app's sign-in, and keeps /artifacts as the path agents export to.
# Later: build from source with OrcaSlicer's deploy/orca/Dockerfile.release.
ARG LABAPP_BASES
FROM ${LABAPP_BASES}/orca-base:a60b71a
ARG REF
USER root
RUN test -n "$REF" && python3 -c 'import sys, urllib.request; [open("/opt/orca-runtime/" + n, "wb").write(urllib.request.urlopen("https://raw.githubusercontent.com/AdamCoulterOz/OrcaSlicer/" + sys.argv[1] + "/deploy/orca/" + n, timeout=60).read()) for n in ("gateway.py", "supervisor.py", "export_store.py")]' "$REF" \
 && rm -rf /artifacts && ln -s /data/artifacts /artifacts
USER 10001:10001
