# lab-app apps

App definitions for Home Lab's lab-app platform, applied with the Lab Apps MCP
(`schema`, `validate`, `plan`, `apply`, `set_secret`, `status`).

| App | Web | MCP | Notes |
|---|---|---|---|
| `printer` | https://printer.adamcoulter.au (only for one-use lab-app upload links) | https://mcp.adamcoulter.au/printer | Builds bambu-printer-mcp at a pinned commit. State in /data: `home/`, `secrets/`. |
| `slicer` | none | https://mcp.adamcoulter.au/slicer | Builds on 3D Printing's `orca-base` in lab-app's registry and adds the gateway at a pinned OrcaSlicer commit. State in /data: `home/`, `artifacts/`. |
| `models` | https://models.adamcoulter.au (sign-in, LAN bypass) | https://mcp.adamcoulter.au/models (scope `models.read`) | Builds model-search-mcp at a pinned commit. State in /data: `sessions.json` (sign-ins, 600), `summaries.json`, `settings.json`. |

## Updating `models`

1. Set `REF` in `models/app.yaml` to the new model-search-mcp commit.
2. `plan` with `app.yaml` and a base64 tar.gz of `models/Dockerfile` as the bundle, then `apply`.

## Moving `printer` and `slicer` from the old ZimaOS setup

Waiting on Home Lab to deploy lab-app's shared folders and upload links. Call
`schema` again first. The printer offers `print-store` and reads `print-outbox`;
the slicer offers `print-outbox` and reads `print-store`. lab-app gives each
share its own setgid group, which both services pick up from the folder.

1. Slicer image: Home Lab copies the server's `orca-mcp:printer-choice-a60b71a`
   into the registry once as 3D Printing's `orca-base:a60b71a` (done 2026-12-03);
   `slicer/Dockerfile` finds it through lab-app's `LABAPP_BASES` build arg. Later, build it from source with OrcaSlicer's
   `deploy/orca/Dockerfile.release` once lab-app's build engine supports it.
2. `plan` slicer and printer (bundle: a base64 tar.gz of each app's Dockerfile). Tell Adam
   anything marked `exposes_more`. `apply` slicer, then printer.
3. Ask Home Lab to copy the old state in (we don't change the server by hand),
   with the old containers stopped, never uninstalled:
   - `/DATA/AppData/bambu-printer-mcp/final-kcuFXE36/home-node/` to `apps/printer/data/home/`
   - `printer-tls-cas.pem`, `device-trust-cas.pem`, `home-assistant-token` and `signing/` from
     `.../final-kcuFXE36/bambu-secrets/` to `apps/printer/data/secrets/` (1000:1000, 0600)
   - `/DATA/AppData/bambu-slicer/state/` to `apps/slicer/data/home/` and
     `.../bambu-slicer/artifacts/` to `apps/slicer/data/artifacts/` (10001:10001)
   The old file exchange is not carried over: it holds finished handoffs only,
   and its files carry the old group.
   (Done 2026-12-03; backup at /DATA/AppData/3d-printing-move-backup-20261204-045512.tar.)
4. The launcher reads the Home Assistant token from `data/secrets/home-assistant-token`
   (lab-app refuses a `*_TOKEN_FILE` env setting); a `BAMBU_QUEUE_HA_TOKEN` secret
   would win over it. The old Handy APK is not carried over: signing renewal uses
   the automatic method. `BAMBU_HANDY_OS_VERSION` (needed for cloud print and the
   remote camera/files) still has to come from the old runtime env.
5. Check: `list_shares`, `get_agent_readiness` and `account_status` on the
   printer, a fresh status of each printer, an HTTPS upload, and a slice handed
   over with `workspace_export_print_plates` and `workspace_adopt_export`.
6. Merge the plugin version that points at `/printer` and `/slicer`, then ask
   Home Lab to remove the old containers, the gateway and its route.

## Known platform gaps (2026-12-03)

- Fixed in lab-app (2026-12-03): it now creates an app's `/data` owned by the user its image runs as
  (1000:1000 here). Earlier the models folder was fixed by hand once.
- The plugin (0.1.8) uses https://mcp.adamcoulter.au/models. The old CasaOS app and
  gateway route (`/3d-printing/models`) can be retired once clients have moved.
- Secrets `THINGIVERSE_CLIENT_ID` and
  `THINGIVERSE_CLIENT_SECRET` are set on the app (values from the "Model Searcher" Thingiverse app). Callback:
  https://models.adamcoulter.au/auth/thingiverse/callback
