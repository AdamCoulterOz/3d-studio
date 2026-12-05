# Model

Model is 3D Studio's code-CAD app. It builds parametric [build123d](https://github.com/gumyr/build123d)
designs inside a shared workspace (see [the workspaces contract](../../docs/contracts/workspaces.md)), measures and renders them,
and offers the designs to 3D Studio's web app ([`apps/web`](../web)), whose Design screen shows them
live in 3D.

- **MCP** (port 3000, `/mcp`): `model_build`, `model_open`, `model_view`, `model_inspect`,
  `model_designs`, `model_check_fit`, `model_examples`, `model_api`, `model_guide`,
  `viewer_url`, and the `model_design` prompt. Listing and managing a workspace's files is the
  Workspace app's job (`workspace_files`).
- **Web API** (port 3001): a workspace's designs, each design's GLB, and an event stream that says
  when one is rebuilt. See [the web APIs contract](../../docs/contracts/web-apis.md).

A design is `design/<name>/` in the workspace: the script, its parameters, STL, STEP, the viewer's
GLB, renders, `build.log` and `result.json`. Model writes only under `design/`.

## Run

```sh
pip install -e '.[test]'
MODEL_WORKSPACE_ROOT=/shares/workspaces MODEL_SCRATCH=/data/jobs \
MODEL_VIEWER_URL=https://studio.example python -m studio_model
pytest -q
```

Environment: `MODEL_WORKSPACE_ROOT`, `MODEL_SCRATCH`, `MODEL_VIEWER_URL` (or `PUBLIC_URL`),
`MODEL_PLATFORM_AUTH=1` (trust the platform's sign-in header and listen on all addresses),
`MCP_HTTP_PORT`, `MCP_HTTP_PATH`, `WEB_PORT`, `MCP_TRANSPORT=stdio`.

## Safety

Design scripts are Python and run in a separate process with a time limit, resource limits and a
minimal environment, but no OS sandbox. Run Model in its own container with only the workspaces
share and its scratch folder mounted.

## Licence

GPL-2.0. The build engine (`studio_model/engine/`) comes from
[bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp)'s CAD tools.
