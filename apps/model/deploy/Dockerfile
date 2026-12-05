# syntax=docker/dockerfile:1
# Model (3D Studio's code-CAD app) from a pinned commit of a public repo.
# REPO and DIR say where the app lives: today AdamCoulterOz/studio-model at its
# root; after the move, AdamCoulterOz/3d-studio with DIR=apps/model.
ARG PY=python:3.13-slim-bookworm

FROM ${PY} AS src
ARG REPO=AdamCoulterOz/studio-model
ARG REF
ARG DIR=.
RUN test -n "$REF" && python - <<'PY'
import io, os, shutil, tarfile, urllib.request
url = f"https://codeload.github.com/{os.environ['REPO']}/tar.gz/{os.environ['REF']}"
with urllib.request.urlopen(url, timeout=120) as r, tarfile.open(fileobj=io.BytesIO(r.read())) as t:
    t.extractall("/tmp/x", filter="data")
top = os.path.join("/tmp/x", os.listdir("/tmp/x")[0], os.environ["DIR"])
shutil.copytree(top, "/src")
PY

FROM ${PY}
# OCP (build123d's kernel) loads libGL and a few X libraries even when nothing is drawn.
RUN apt-get update && apt-get install -y --no-install-recommends \
      libgl1 libegl1 libglib2.0-0 libxrender1 libxext6 libxi6 libsm6 libfontconfig1 libgomp1 \
    && rm -rf /var/lib/apt/lists/*
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    MPLCONFIGDIR=/tmp/mpl HOME=/tmp \
    MODEL_WORKSPACE_ROOT=/shares/workspaces MODEL_SCRATCH=/data/jobs \
    MCP_HTTP_PORT=3000 MCP_HTTP_PATH=/mcp WEB_PORT=3001
WORKDIR /app
COPY --from=src /src /app
RUN --mount=type=cache,target=/root/.cache/pip pip install /app \
    && python -c "import build123d, yacv_server, studio_model.mcp_tools; print('build123d', build123d.__version__)"
USER 1000:1000
EXPOSE 3000 3001
CMD ["python", "-m", "studio_model"]
