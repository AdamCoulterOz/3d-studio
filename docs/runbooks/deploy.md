# Deploying an app on lab-app

Every 3D Studio app runs on Home Lab's lab-app platform. Each app is an
`apps/<app>/app.yaml` record plus `apps/<app>/Dockerfile`, applied with the Lab Apps MCP
(`schema`, `validate`, `plan`, `apply`, `set_secret`, `status`). lab-app signs
callers in and passes the user on as `X-Auth-*` headers; the apps only let in
the users they list (`adam`).

Live today (the renames to `browse`, `slice` and `print` and the move to the
3d-studio build are in progress):

| Folder | lab-app app | Web | MCP | Builds from | Notes |
|---|---|---|---|---|---|
| `apps/print` | `printer` | API at https://studio.adamcoulter.au/print (not applied yet); file uploads come in through lab-app uploads, callback `/hooks/model` | https://mcp.adamcoulter.au/printer | bambu-printer-mcp at `REF` | State in /data: `home/`, `secrets/`. |
| `apps/slice` | `slicer` | none | https://mcp.adamcoulter.au/slicer | `orca-base` image in lab-app's registry, plus `gateway.py`, `supervisor.py`, `export_store.py` from `REPO`/`DIR` at `REF` (`apps/slice/gateway` in this repo) | State in /data: `home/`, `artifacts/`. |
| `apps/browse` | `models` | Live: its own page at https://models.adamcoulter.au. Next: API at https://studio.adamcoulter.au/browse | https://mcp.adamcoulter.au/models (scope `models.read`) | 3d-studio `apps/browse` at `REF` | State in /data: `sessions.json` (sign-ins, 600), `summaries.json`, `settings.json`, `saved.json` (Saved list), `matches.json` (same-model matches). |
| `apps/workspace` | `workspace` | Live: its own page at https://studio.adamcoulter.au/. Next: API at https://studio.adamcoulter.au/workspace | https://mcp.adamcoulter.au/workspace | 3d-studio `apps/workspace` at `REF` | Offers the `workspaces` share. |
| `apps/model` | `model` | Live: its own viewer at https://studio.adamcoulter.au/model. Next: API at the same path | https://mcp.adamcoulter.au/model | 3d-studio `apps/model` at `REF` | Mounts `workspaces`; viewer uses `proxy.stream`. |
| `apps/web` | `studio-web` (not applied yet) | https://studio.adamcoulter.au/ | none | 3d-studio `apps/web` at `REF` | Serves the one web page; keeps nothing. |

The printer and slicer swap files through two lab-app shared folders. The
printer offers `print-store` and reads `print-outbox`; the slicer offers
`print-outbox` and reads `print-store`. lab-app gives each share its own setgid
group, which both services pick up from the folder.

## Moving to the one web app

The code in this repo now has one web app (`apps/web`) and API-only apps, as
[the web APIs contract](../contracts/web-apis.md) describes. The live apps still serve their own pages until
they are rebuilt, so switch them together, with Adam's OK for each apply:

1. Set `REF` in `apps/web/app.yaml` and in the Workspace, Browse, Model and Print records to the
   merge commit.
2. Apply `studio-web` (it takes the site's `/`), then Workspace, Browse, Model and Print, which move
   from `web` to `api`. Between the first and the last apply some screens show "not connected".
3. In the Thingiverse developer app, set the callback URL to
   `https://studio.adamcoulter.au/browse/auth/thingiverse/callback`.
4. Check: the site opens on the workspace list, a search works in Find, a design shows in 3D, and
   the Printers screen shows both printers. `https://models.adamcoulter.au` stops answering.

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
   - printer: `get_agent_readiness`, `account_status`, a fresh status of each
     printer, and an HTTPS upload.
   - slicer: a slice handed over with `workspace_export_print_plates` and
     adopted with `workspace_adopt_export` on the printer.
   - models: `site_status` and a search.
   - studio-web: the site opens and each screen loads without a "not connected" message.
6. Merge the `REF` change here.

## Agent guides and the plugin

Each MCP app's `mcp.guide` (in its `app.yaml`) is what agents read: lab-app
publishes it as a skill beside the app's connector. `plugin/plugin.yaml` bundles the
apps into one "3D Printing" plugin (`publish_plugin`). lab-app rebuilds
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
  (1000:1000 for printer and models, 10001:10001 for slicer).
- Upload links take at most 128 MiB until lab-app supports `proxy.max_body`.
- Models has the `THINGIVERSE_CLIENT_ID` and `THINGIVERSE_CLIENT_SECRET`
  secrets set (from the "Model Searcher" Thingiverse app). Its callback is
  https://models.adamcoulter.au/auth/thingiverse/callback.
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
