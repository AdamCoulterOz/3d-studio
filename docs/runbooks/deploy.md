# Deploying an app on lab-app

Every 3D Studio app runs on Home Lab's lab-app platform. Each app is an
`apps/<app>/app.yaml` record plus `apps/<app>/Dockerfile`, applied with the Lab Apps MCP
(`schema`, `validate`, `plan`, `apply`, `set_secret`, `status`). lab-app signs
callers in and passes the user on as `X-Auth-*` headers; the apps only let in
the users they list (`adam`).

Live today (renamed from `models`, `slicer` and `printer` on 2026-12-05 with lab-app's `rename_app`;
the old MCP addresses stopped answering, with no redirect):

| Folder | lab-app app | Web | MCP | Builds from | Notes |
|---|---|---|---|---|---|
| `apps/print` | `print` | API at https://studio.adamcoulter.au/print | https://mcp.adamcoulter.au/print | 3d-studio `apps/print` at `REF` (printer engine pinned in its `package-lock.json`) | Mounts `workspaces` read-only. State in /data: `home/` (with `studio-files/`, its checked copies of plates), `secrets/`. |
| `apps/slice` | `slice` | none | https://mcp.adamcoulter.au/slice | `orca-base` image in lab-app's registry, plus the gateway's Python files (`gateway.py`, `supervisor.py`, `workspace.py`, `protocol.py`, `orca_backend.py`, `studio_store.py`) from `REPO`/`DIR` at `REF` (`apps/slice/gateway` in this repo) | Mounts `workspaces` read-write and writes only `slice/`. State in /data: `home/`, `artifacts/`. |
| `apps/browse` | `browse` | API at https://studio.adamcoulter.au/browse | https://mcp.adamcoulter.au/browse (scope `browse.read`) | 3d-studio `apps/browse` at `REF` | State in /data: `sessions.json` (sign-ins, 600), `summaries.json`, `settings.json`, `saved.json` (Saved list), `matches.json` (same-model matches). |
| `apps/workspace` | `workspace` | API at https://studio.adamcoulter.au/workspace | https://mcp.adamcoulter.au/workspace | 3d-studio `apps/workspace` at `REF` | Offers the `workspaces` share. |
| `apps/model` | `model` | API at https://studio.adamcoulter.au/model | https://mcp.adamcoulter.au/model | 3d-studio `apps/model` at `REF` | Mounts `workspaces`; viewer uses `proxy.stream`. |
| `apps/web` | `studio-web` | https://studio.adamcoulter.au/ | none | 3d-studio `apps/web` at `REF` | Serves the one web page; keeps nothing. |

All apps share files through one lab-app share, `workspaces`, which the Workspace app offers.
Browse writes `sources/`, Model `design/`, Slice `slice/`; Print only reads, and copies a plate
into its own storage before using it ([the workspaces contract](../contracts/workspaces.md)).
lab-app gives the share a setgid group, which every app picks up from the folder.

## The one web app

Live since 2026-12-05: `studio-web` serves the page at the site's `/`, and Workspace, Browse and
Model are `api` apps under it, as [the web APIs contract](../contracts/web-apis.md) describes.
`https://models.adamcoulter.au` no longer answers.

Print joined on 2026-12-05 with its API at `/print`, built from this repo.

## The plugin

lab-app publishes all five MCP apps as one plugin, `3d-studio` ([plugin/plugin.yaml](../../plugin/plugin.yaml)),
with `publish_plugin`. Each app's `mcp.guide` becomes a skill and its MCP a connector; the bundle's
`studio` skill explains how a job moves between the apps. lab-app rebuilds the plugin, with a new
version, whenever an app, a guide or the bundle changes, and uploads it to claude.ai itself. It replaced
the `3d-printing` bundle (printer, slicer, models) and the separate `workspace` and `model` plugins.

Things learned on the way:

- Two apps can't hold the same site path, so an app must leave `/` before another takes it.
- lab-app sets `WEB_PORT` itself (to the `web` or `api` port) and refuses it in `env`.

## Updating an app

1. Merge the change, then set `REF` in the app's `app.yaml` to the merge
   commit. Apps built from this repo use `REPO: AdamCoulterOz/3d-studio` and
   `DIR: apps/<app>`. Apps not moved yet still build from their old repo
   (see the table above).
2. Call `schema` if it has been a while, in case lab-app has changed.
3. `validate`, then `plan` with the `app.yaml` and a base64 tar.gz of the app's
   Dockerfile as the bundle. Get Adam's OK before every apply. Tell Adam about anything marked `exposes_more`.
4. `apply`, then check `status`.
5. Check the app works:
   - print: `get_agent_readiness`, `account_status`, a fresh status of each
     printer, and `studio_take_file` on a plate in a workspace's `slice/`.
   - slice: `slice_open` on a workspace, `slice_take_file` of a model, a slice, and
     `slice_export_plates` saving a plate in `slice/`.
   - browse: `site_status` and a search.
   - workspace and model: `workspace_list`, and a `model_build` of a small design.
   - studio-web: the site opens and each screen loads without a "not connected" message.
6. Merge the `REF` change here.

## Agent guides and the plugin

Each MCP app's `mcp.guide` (in its `app.yaml`) is what agents read: lab-app
publishes it as a skill beside the app's connector. `plugin/plugin.yaml` bundles the
apps into one "3D Studio" plugin (`publish_plugin`). lab-app rebuilds
and re-versions the plugin whenever an app, a guide or the bundle changes, and
claude.ai picks up the new version by itself. Update a guide whenever the
app's MCP tools change; a guide-only apply doesn't restart the app.

Restarting the services is fine during a print.

## Things to know

- The printer reads the Home Assistant token from `data/secrets/home-assistant-token`
  (lab-app refuses a `*_TOKEN_FILE` env setting). A `BAMBU_QUEUE_HA_TOKEN` secret
  would win over it.
- Printer signing renews by the automatic method (`BAMBU_SIGNING_BOOTSTRAP_ENABLED`).
  `BAMBU_HANDY_OS_VERSION` stays `headless-runtime-1`.
- The slicer base image is a one-time copy of the old server image
  (`orca-mcp:printer-choice-a60b71a`, kept as `orca-base:a60b71a`). Once
  lab-app's build engine can build it from source, switch to OrcaSlicer's
  `deploy/orca/Dockerfile.release`.
- lab-app creates an app's `/data` owned by the user its image runs as
  (1000:1000 for Print and Browse, 10001:10001 for Slice).
- Upload links (the Workspace app's `workspace_upload_link`) take up to 2 GiB.
- Browse has the `THINGIVERSE_CLIENT_ID` and `THINGIVERSE_CLIENT_SECRET`
  secrets set (from the "Model Searcher" Thingiverse app). Its Thingiverse callback
  must point at Browse's current address (see apps/browse/README.md), not the retired
  https://models.adamcoulter.au.
- We don't change the server by hand. Copying data in or out, removing an app,
  or anything about Caddy, DNS or sign-in is a request to Home Lab. Never
  uninstall an old app copy yourself: on ZimaOS that deletes its folders.

## The move from the old ZimaOS setup (done)

On 2026-12-03 the printer and slicer moved here from their old CasaOS
containers, which sat behind an OAuth gateway at
`https://mcp.adamcoulter.au/3d-printing` and `/3d-printing/slicer` (models
was at `/3d-printing/models`). Home Lab copied the old state in and then
removed the old containers, the gateway and the `/3d-printing` routes. A backup
of the old state is at `/DATA/AppData/3d-printing-move-backup-20261204-045512.tar`
on ZimaOS. The gateway's Entra app is recorded in [`../history/entra-bambu-mcp-gateway.md`](../history/entra-bambu-mcp-gateway.md).
