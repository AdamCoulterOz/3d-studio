# Entra app: Bambu MCP Gateway (retired)

This app registration signed people in for the old OAuth gateway that sat in
front of the printer, slicer and model search on ZimaOS. Home Lab removed that
gateway and its `/3d-printing` routes on 2026-12-03/04. All three services now
run on lab-app, and lab-app signs callers in with Home Lab's own setup, so
nothing in this repo uses this app any more.

This project still owns the registration. It is safe to delete it in Entra once
you are happy nothing else points at it. Until then, this is the record of it.
No secrets are recorded here.

| Setting | Value |
|---|---|
| Display name | Bambu MCP Gateway |
| Application (client) ID | `471cd66a-e7ed-4232-86f2-48af1e4d4939` |
| Sign-in audience | Single tenant (`AzureADMyOrg`) |
| Application ID URI | `api://471cd66a-e7ed-4232-86f2-48af1e4d4939` |
| Scopes | `mcp_access`, `slicer_access`, `models_access` (one per old gateway route) |
| Redirect URIs | `https://mcp.adamcoulter.au/auth/callback`, `/slicer-auth/auth/callback`, `/models-auth/auth/callback` (all gone with the gateway) |
| Client secret | "Bambu MCP gateway bridge 90 day", expires 2027-02-15. Do not renew it; let it lapse or delete the app. |

The gateway's code and compose files used to live in `zimaos/` in this repo.
They are in Git history (before this file moved here) if you ever need them.
