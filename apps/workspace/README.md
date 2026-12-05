# Workspace

Shared workspaces for 3D Studio. A workspace is one folder for one job: the
files pulled from model sites, the designs made from them and the sliced
plates. The Browse, Model, Slice and Print apps all work in the same folder,
so an agent only ever passes a workspace ID and a path between them, never the
file itself.

This app creates, lists, renames and deletes workspaces, and brings files in
from a public link or an upload. [the workspaces contract](../../docs/contracts/workspaces.md) is the contract
the other apps follow.

## MCP tools

| Tool | What it does |
| --- | --- |
| `workspace_create` | Create a workspace; returns its readable ID |
| `workspace_list` | All workspaces, newest first |
| `workspace_files` | Files in a workspace, with size, SHA-256 and where each came from |
| `workspace_rename` | Change the name or notes |
| `workspace_delete` | Move a workspace to the trash |
| `workspace_import_url` | Download a public https link into `sources/` |
| `workspace_upload_link` | A one-use upload link (lab-app uploads) into `sources/` |
| `workspace_read` | Look at an image or text file |

## Web API

For 3D Studio's web app ([`apps/web`](../web)), which draws the workspace list and each
workspace's files: list, create, rename, read a file, upload into `sources/` and delete from
it. The calls are in [the web APIs contract](../../docs/contracts/web-apis.md).

## Running

```
npm ci && npm run build
WORKSPACE_ROOT=/shares/workspaces node dist/index.js
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `WORKSPACE_ROOT` | `/shares/workspaces` | The shared folder |
| `MCP_HTTP_PORT`, `MCP_HTTP_PATH` | `3000`, `/mcp` | MCP endpoint |
| `WEB_PORT` | `3001` | Web page (`0` turns it off) |
| `WORKSPACE_PLATFORM_AUTH` | unset | `1` behind lab-app: trusts its sign-in, listens on all addresses |
| `LABAPP_URL`, `LABAPP_TOKEN` | from lab-app | Turn on upload links |
| `WORKSPACE_UPLOAD_DIR` | `/data/incoming` | Where lab-app saves uploads |
| `WORKSPACE_UPLOAD_NAME` | `file` | The upload's name in app.yaml |
| `WORKSPACE_MAX_FILE_BYTES` | 2 GiB | Largest file |
| `MCP_TRANSPORT` | unset | `stdio` for a local MCP over stdin/stdout |

Without platform sign-in the MCP listens only on 127.0.0.1.

## Tests

```
npm test
```
