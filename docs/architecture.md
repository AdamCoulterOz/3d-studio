# How 3D Studio fits together

## The five apps

```
             studio.adamcoulter.au (one sign-in)
   /            /browse        /model
   │               │              │
 Workspace ──── Browse ──────── Model ──────── Slice ──────── Print ──── printers
   │               │              │              │              │
   └───────────────┴──── /shares/workspaces/<id>/ ─────────────┘
```

| App | lab-app name | MCP | Web | Writes in a workspace |
|---|---|---|---|---|
| Workspace | `workspace` | `mcp.adamcoulter.au/workspace` | `studio.adamcoulter.au/` | `workspace.json`, `sources/` |
| Browse | `browse` | `mcp.adamcoulter.au/browse` | `studio.adamcoulter.au/browse` | `sources/` |
| Model | `model` | `mcp.adamcoulter.au/model` | `studio.adamcoulter.au/model` (live viewer) | `design/` |
| Slice | `slice` | `mcp.adamcoulter.au/slice` | none | `slice/` |
| Print | `print` | `mcp.adamcoulter.au/print` | none | nothing (keeps a private copy) |

All five belong to lab-app owner `3d-printing`. No app may be called `studio`, because that is the
web site's name.

## Shared workspaces

A workspace is one folder per job. Workspace is the only app that creates, renames or deletes one.
Workspace offers the lab-app share `workspaces`; the other four mount it read-write at
`/shares/workspaces`. Each app writes only its own sub-folder and reads everything. Print copies a
plate into its own store, checked by SHA-256, before it inspects, queues or prints it.

The full rules: [contracts/workspaces.md](contracts/workspaces.md).

## Calls between apps

An app lists the apps it calls under `calls:` in its `app.yaml`. lab-app then gives it
`LABAPP_TOKEN`, and it calls `https://mcp.adamcoulter.au/<app>` as a normal MCP client with
`Authorization: Bearer $LABAPP_TOKEN`. The called app sees `X-Auth-App: <caller>`; when a person calls,
that header is absent. For example, Print calls Model for `cad_run` and `cad_check_fit`.

## Sign-in

lab-app signs every caller in and passes who they are as `X-Auth-*` headers. Apps trust those headers
and nothing else, and only let in the people their `app.yaml` lists. The web pages share one site,
`studio.adamcoulter.au`, with path routing: lab-app strips the path prefix and sends
`X-Forwarded-Prefix`, so pages use relative links. Model's viewer streams over SSE or WebSocket
(`proxy.stream: true`) and reconnects by itself, because lab-app may close a WebSocket after a gateway
reload.

## Agents

lab-app publishes all five apps as one Claude plugin, **3D Studio** ([plugin/plugin.yaml](../plugin/plugin.yaml)):
one connector and one skill per app (from each `mcp.guide`) and a shared `studio` skill that explains
how a job moves between the apps.

## Code that lives elsewhere

| Fork | What 3D Studio uses from it |
|---|---|
| [bambu-printer-mcp](https://github.com/AdamCoulterOz/bambu-printer-mcp) | The printer engine Print is built on: account sign-in, signed controls, camera, several printers. Print installs it at a pinned commit and adds the print queue and AMS drying as an extension. |
| [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer) (upstream; our fork was deleted) | Nothing of ours: Slice runs an OrcaSlicer build with its built-in MCP and adds the gateway in `apps/slice`. |
| [ha-bambulab](https://github.com/AdamCoulterOz/ha-bambulab) | The Home Assistant integration for the printers. Studio-only entities live in `home-assistant/`. |

## Home Assistant

HA runs outside lab-app. It shows the printers through ha-bambulab, and the print queue and AMS drying
through events and snapshots from Print. Dashboards and the alert automation are in
[`home-assistant/`](../home-assistant).
