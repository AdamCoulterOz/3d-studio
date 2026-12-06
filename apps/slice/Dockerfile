# Slice's runtime image, built from the OrcaSlicer bundle the orca-build
# workflow publishes as a GitHub release (upstream OrcaSlicer, pinned in
# gateway/build-ci.sh), with the gateway files at REF on top.
# The first stage follows gateway/Dockerfile.release; keep the two in step.
# BUNDLE_TAG and BUNDLE_SHA256 name the release and the SHA-256 in its
# orca-dev-linux-amd64.tar.gz.sha256. REPO, REF and DIR say where the gateway
# files come from (app.yaml sets them). /artifacts, the slicer's private export
# folder, is a link into lab-app's /data.
ARG BUNDLE_TAG=orca-build-83ba431
ARG BUNDLE_SHA256=e4d19f08346f501e9637b8381b167f6b2bb9b78bd95c9d73ca65b533c9123b5c

FROM --platform=linux/amd64 ubuntu:24.04 AS unpack
ARG DEBIAN_FRONTEND=noninteractive
ARG BUNDLE_TAG
ARG BUNDLE_SHA256
ARG REPO=AdamCoulterOz/3d-studio
ARG REF
ARG DIR=apps/slice/gateway
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libfuse2t64 python3 && rm -rf /var/lib/apt/lists/*
WORKDIR /bundle
RUN set -eu; test -n "$REF"; echo "$BUNDLE_TAG" | grep -Eq '^orca-build-[A-Za-z0-9._-]+$'; echo "$BUNDLE_SHA256" | grep -Eq '^[0-9a-f]{64}$'; \
    python3 -c 'import sys, urllib.request; urllib.request.urlretrieve("https://github.com/AdamCoulterOz/3d-studio/releases/download/" + sys.argv[1] + "/orca-dev-linux-amd64.tar.gz", "/tmp/bundle.tar.gz")' "$BUNDLE_TAG"; \
    echo "$BUNDLE_SHA256  /tmp/bundle.tar.gz" | sha256sum -c -; tar -xzf /tmp/bundle.tar.gz -C /bundle --no-same-owner; rm /tmp/bundle.tar.gz; \
    mkdir /gateway; python3 -c 'import sys, urllib.request; [open("/gateway/" + n, "wb").write(urllib.request.urlopen(f"https://raw.githubusercontent.com/{sys.argv[1]}/{sys.argv[2]}/{sys.argv[3]}/{n}", timeout=60).read()) for n in ("verify_bundle.py", "gateway.py", "supervisor.py", "workspace.py", "protocol.py", "orca_backend.py", "studio_store.py", "setup_plan.py", "recipes.py", "print_client.py", "orca-session", "LICENSE.gateway.txt")]' "$REPO" "$REF" "$DIR"
RUN set -eu; test "$(cat ORCA_COMMIT)" = e20db290c41acd72df61a58591706f24c2b05640; \
    test "$(cat ORCA_SOURCE_TREE)" = f06667f4a8f7035d7d5098e224ebf5d5f2dc0d57; \
    test "$(wc -l < ORCA_COMMIT)" -eq 1; test "$(wc -l < ORCA_SOURCE_TREE)" -eq 1; grep -Eq '^[0-9a-f]{40}$' BUILD_REPOSITORY_COMMIT; \
    test "$(wc -l < BUILD_REPOSITORY_COMMIT)" -eq 1; python3 /gateway/verify_bundle.py; \
    set -- build/OrcaSlicer_Linux_V*.AppImage; test "$#" -eq 1; test -f "$1"; \
    test -f tools/mcp/orca_mcp.py; test -f LICENSE.txt; chmod +x "$1"; "$1" --appimage-extract; \
    test -x squashfs-root/AppRun

FROM --platform=linux/amd64 ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends python3 xvfb xauth libgl1-mesa-dri libgl1 libopengl0 libgtk-3-0t64 libwebkit2gtk-4.1-0 ca-certificates dbus-x11 libfuse2t64 locales && rm -rf /var/lib/apt/lists/* \
 && localedef -i en_US -f UTF-8 en_US.UTF-8 \
 && useradd --create-home --uid 10001 orca
ENV LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
COPY --from=unpack /bundle/squashfs-root/ /opt/orca/
COPY --from=unpack /bundle/tools/mcp/ /opt/orca-harness/
COPY --from=unpack /bundle/LICENSE.txt /opt/orca-license/LICENSE.txt
# The upstream MCP harness resolves bundled vendor profiles two levels above its script path.
RUN ln -s /opt/orca/resources /resources
COPY --from=unpack /gateway/ /opt/orca-runtime/
RUN rm /opt/orca-runtime/verify_bundle.py && chmod 644 /opt/orca-runtime/*.py /opt/orca-runtime/LICENSE.gateway.txt \
 && chmod 755 /opt/orca-runtime/orca-session && test -x /usr/bin/dbus-run-session && test -x /usr/bin/dbus-daemon
# The extracted public AppImage can contain root-only directories. Do not follow symlinks.
RUN find -P /opt/orca -type d -exec chmod a+rx {} + \
 && find -P /opt/orca -type f -exec chmod a+rX {} +
RUN ln -s /data/artifacts /artifacts
USER 10001:10001
RUN python3 -c 'import os; root="/opt/orca"; bad=[p for base, dirs, files in os.walk(root, followlinks=False) for p in [base] + [os.path.join(base, n) for n in dirs + files] if not os.path.islink(p) and not os.access(p, os.R_OK)]; assert not bad, bad[:5]; assert os.access("/opt/orca/AppRun", os.X_OK) and os.access("/opt/orca/libexec/orca-slicer-env", os.X_OK)'
RUN python3 -c 'import ctypes; ctypes.CDLL("libOpenGL.so.0")'
WORKDIR /home/orca
ENV HOME=/home/orca ORCA_MCP_SESSION=/home/orca/.cache/orca-mcp/session.json
CMD ["python3", "/opt/orca-runtime/supervisor.py"]
