# The hosted Orca runtime image is built from the OrcaSlicer fork's CI bundle
# (deploy/orca) and exists only on the server. This adds the gateway files at
# REF, which serve a TCP port behind lab-app's sign-in, and the shared-files group.
ARG BASE=orca-mcp:printer-choice-a60b71a
FROM ${BASE}
ARG REF
USER root
# lab-app builds with the legacy builder, so no RUN heredocs here.
RUN test -n "$REF" && python3 -c 'import sys, urllib.request; [open("/opt/orca-runtime/" + n, "wb").write(urllib.request.urlopen("https://raw.githubusercontent.com/AdamCoulterOz/OrcaSlicer/" + sys.argv[1] + "/deploy/orca/" + n, timeout=60).read()) for n in ("gateway.py", "supervisor.py")]' "$REF"
# State and exports live in /data. /artifacts stays the path agents export to.
RUN groupadd -g 10002 print-files && usermod -aG print-files orca \
 && rm -rf /artifacts && ln -s /data/artifacts /artifacts
ENV HOME=/data/home ORCA_STATE_ROOT=/data/home ORCA_ARTIFACT_ROOT=/data/artifacts \
    ORCA_MCP_SESSION=/data/home/.cache/orca-mcp/session.json
WORKDIR /data/home
USER 10001:10001
EXPOSE 3000
