# lab-app apps

App definitions for Home Lab's lab-app platform, applied with the Lab Apps MCP
(`schema`, `validate`, `plan`, `apply`, `set_secret`, `status`).

| App | Web | MCP | Notes |
|---|---|---|---|
| `printer` | https://printer.adamcoulter.au (only the one-use upload path, `/mcp/workspace-uploads/`, is open) | https://mcp.adamcoulter.au/printer | Builds bambu-printer-mcp at a pinned commit. Needs shares. State in /data: `home/`, `secrets/`. |
| `slicer` | none | https://mcp.adamcoulter.au/slicer | Builds on the server's Orca runtime image and adds the gateway at a pinned OrcaSlicer commit. Needs shares. State in /data: `home/`, `artifacts/`. |
| `models` | https://models.adamcoulter.au (sign-in, LAN bypass) | https://mcp.adamcoulter.au/models (scope `models.read`) | Builds model-search-mcp at a pinned commit. State in /data: `sessions.json` (sign-ins, 600), `summaries.json`, `settings.json`. |

## Updating `models`

1. Set `REF` in `models/app.yaml` to the new model-search-mcp commit.
2. `plan` with `app.yaml` and a base64 tar.gz of `models/Dockerfile` as the bundle, then `apply`.

## Moving `printer` and `slicer` from the old ZimaOS setup

Waiting on lab-app `shares` (apply refuses them until Home Lab adds them). The two
services hand sliced files to each other through `print-store` (printer writes,
slicer reads) and `print-outbox` (slicer writes, printer reads). Both use group
10002, so each share needs group 10002, mode 2770 and the setgid bit.

1. `plan` each app (bundle: a base64 tar.gz of its Dockerfile). Read anything
   marked `exposes_more` to Adam, then `apply`.
2. Stop the old `bambu-printer-mcp` and `orca-slicer` containers (stop only,
   never uninstall: uninstalling deletes their folders), then copy, keeping
   owners and modes:
   - `/DATA/AppData/bambu-printer-mcp/final-kcuFXE36/home-node/` to `apps/printer/data/home/`
   - from `.../final-kcuFXE36/bambu-secrets/`: `printer-tls-cas.pem`,
     `device-trust-cas.pem` and `signing/` to `apps/printer/data/secrets/` (1000:1000, 0600)
   - `/DATA/AppData/bambu-slicer/state/` to `apps/slicer/data/home/` and
     `/DATA/AppData/bambu-slicer/artifacts/` to `apps/slicer/data/artifacts/` (10001:10001)
   - `/DATA/AppData/bambu-file-exchange/store/` and `outbox/` into the two shares.
     Workspaces made before the move keep their old `/exchange/...` paths and
     are not carried over; finish or re-export them after the move.
   Before copying, compare the old `direct-launch.sh` (it may set more variables, such as TUTK or cloud print) with `printer/app.yaml` env.
3. `set_secret` on `printer`: `BAMBU_QUEUE_HA_TOKEN` (the Home Assistant token)
   and `BAMBU_QUEUE_HA_NOTIFY` (the notify service from the old runtime-env.sh).
4. Check: `get_agent_readiness` and `account_status` on the printer, a fresh
   status of each printer, and a slice handed over with
   `workspace_export_print_plates` and `workspace_adopt_export`.
5. Merge the plugin version that points at `/printer` and `/slicer`, then ask
   Home Lab to remove the old containers, the gateway and its route.

## Known platform gaps (2026-12-03)

- Fixed in lab-app (2026-12-03): it now creates an app's `/data` owned by the user its image runs as
  (1000:1000 here). Earlier the models folder was fixed by hand once.
- The plugin (0.1.8) uses https://mcp.adamcoulter.au/models. The old CasaOS app and
  gateway route (`/3d-printing/models`) can be retired once clients have moved.
- Secrets `THINGIVERSE_CLIENT_ID` and
  `THINGIVERSE_CLIENT_SECRET` are set on the app (values from the "Model Searcher" Thingiverse app). Callback:
  https://models.adamcoulter.au/auth/thingiverse/callback
