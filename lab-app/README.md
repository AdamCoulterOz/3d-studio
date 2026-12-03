# lab-app apps

App definitions for Home Lab's lab-app platform, applied with the Lab Apps MCP
(`schema`, `validate`, `plan`, `apply`, `set_secret`, `status`).

| App | Web | MCP | Notes |
|---|---|---|---|
| `models` | https://models.adamcoulter.au (sign-in, LAN bypass) | https://mcp.adamcoulter.au/models (scope `models.read`) | Builds model-search-mcp at a pinned commit. State in /data: `sessions.json` (sign-ins, 600), `summaries.json`, `settings.json`. |

## Updating `models`

1. Set `REF` in `models/app.yaml` to the new model-search-mcp commit.
2. `plan` with `app.yaml` and a base64 tar.gz of `models/Dockerfile` as the bundle, then `apply`.

## Known platform gaps (2026-12-03)

- lab-app created `/data` as root:root 755, but the image runs as 1000:1000, so the
  app crash-looped. It was fixed by hand on ZimaOS
  (`/DATA/AppData/lab-app/apps/models/data`, chown 1000:1000, chmod 700). Check it
  after each apply until Home Lab fixes this.
- The plugin (0.1.8) uses https://mcp.adamcoulter.au/models. The old CasaOS app and
  gateway route (`/3d-printing/models`) can be retired once clients have moved.
- Secrets `THINGIVERSE_CLIENT_ID` and
  `THINGIVERSE_CLIENT_SECRET` are set on the app (values from the "Model Searcher" Thingiverse app). Callback:
  https://models.adamcoulter.au/auth/thingiverse/callback
