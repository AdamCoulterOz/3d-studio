# Entra app: Bambu MCP Gateway

The OAuth gateway in this folder signs people in through one Entra ID app
registration. This project owns it: change it here first, then in Entra, and
keep the two in step. No secrets are recorded here.

| Setting | Value |
|---|---|
| Display name | Bambu MCP Gateway |
| Application (client) ID | `471cd66a-e7ed-4232-86f2-48af1e4d4939` |
| Sign-in audience | Single tenant (`AzureADMyOrg`) |
| Application ID URI | `api://471cd66a-e7ed-4232-86f2-48af1e4d4939` |
| Access token version | 2 |
| Implicit grant | Off (no access or ID tokens) |

## Scopes (Expose an API)

One delegated (User) scope per gateway resource. All three are also listed under
the app's own API permissions, so it asks for them when signing in.

| Scope | Resource path | Gateway auth base |
|---|---|---|
| `mcp_access` | `/3d-printing` (printer) | `/` |
| `slicer_access` | `/3d-printing/slicer` (Orca) | `/slicer-auth` |
| `models_access` | `/3d-printing/models` (model search, added 2026-12-02) | `/models-auth` |

## Redirect URIs (Web)

- `https://mcp.adamcoulter.au/auth/callback`
- `https://mcp.adamcoulter.au/slicer-auth/auth/callback`
- `https://mcp.adamcoulter.au/models-auth/auth/callback`

These are the gateway's own callbacks from Entra. The MCP clients' redirect
URIs (Claude, ChatGPT, localhost) are checked by the gateway, not by Entra; see
`allowed_client_redirect_uris` in `runtime.py` and `dual_runtime.py`.

## Client secret

One client secret, "Bambu MCP gateway bridge 90 day", **expires 2027-02-15**.
It lives only in the gateway's private secret file (`MCP_ENTRA_SECRET_FILE`).
Before it expires, add a new secret in Entra, write it to that file
(owner 1000, mode 0600), recreate the gateway container, check that sign-in
works, then delete the old secret.

## Adding a resource

1. Add a scope under Expose an API, and add it to the app's API permissions.
2. Add `https://<host>/<auth-base>/auth/callback` as a Web redirect URI.
3. Give the resource its own JWT key, storage key, state directory and backend
   bearer in the gateway (see `models_routes` in `dual_runtime.py`).

The live gateway runs an older copy of `dual_runtime.py`, with the tenant and
origin hard-coded in `runtime.py`. The model search route was patched into
that copy as image `local/mcp-auth:models-20261202`. Its compose backup is
`docker-compose.pre-models-20261202.yml` in the CasaOS app folder.
