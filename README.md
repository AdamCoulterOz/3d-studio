# 3D Studio

Adam's home 3D printing studio: five small apps that take a job from an idea or a
found model to a finished print, plus the setup they run on. Everything specific to
this studio lives here. The forks it builds on ([bambu-printer-mcp], [OrcaSlicer],
[ha-bambulab]) hold only work that could go upstream.

| App | What it does | Code |
|---|---|---|
| **Workspace** | Creates and manages workspaces: one shared folder per job. Brings files in by link or upload. | [`apps/workspace`](apps/workspace) |
| **Browse** | Searches Printables, MakerWorld and Thingiverse together and pulls files into a workspace. | [`apps/browse`](apps/browse) |
| **Model** | Designs and edits parts as build123d code-CAD, with a live 3D viewer. | [`apps/model`](apps/model) |
| **Slice** | A hosted OrcaSlicer that slices a workspace's models into print plates. | [`apps/slice`](apps/slice) |
| **Print** | Runs the Bambu printers: status, camera, AMS and drying, the print queue, printing. | [`apps/print`](apps/print) |
| **Web** | The one web page for all of it, at `studio.adamcoulter.au`: pick a workspace, then find, design, slice and print. | [`apps/web`](apps/web) |

Each of the five apps is an MCP server for agents, and most also offer a small web API that the
Web app draws its screens from. They all run on
Home Lab's lab-app platform and share one `workspaces` folder. How they fit together:
[docs/architecture.md](docs/architecture.md).

## What's here

| Folder | What it holds |
|---|---|
| [`apps/`](apps) | One folder per app: its code, tests, README, `app.yaml` (the lab-app record) and `Dockerfile`. |
| [`plugin/`](plugin) | The plugin bundle lab-app publishes to Claude: every app's MCP connector and guide, plus the shared skill. |
| [`docs/`](docs) | [Architecture](docs/architecture.md), [contracts between apps](docs/contracts), [runbooks](docs/runbooks) and [history](docs/history). |
| [`home-assistant/`](home-assistant) | Printer dashboards, the printer alert automation and the retired drying package. |
| [`cloud-env/`](cloud-env) | Setup, startup and cleanup scripts for Claude cloud sessions. |
| [`capabilities/`](capabilities) | lab-app capabilities this project publishes for cloud sessions. |
| [`tools/`](tools) | Small helpers, such as reading and saving HA dashboards. |

## Where things run

- **lab-app** on ZimaOS runs every app and signs callers in. Home Lab owns lab-app, Caddy, sign-in,
  DNS and the router; we only send app records. MCPs are at `https://mcp.adamcoulter.au/<app>`.
- **Home Assistant** runs in its own container on ZimaOS, not on lab-app.
- **Printers**: an X2D (the default) and an A1, both on the Bambu account and in cloud mode. Home Lab
  keeps their LAN address reservations on the router.

## Rules

- **No secrets in Git.** This repo is public. Tokens, access codes, signing material, account state and
  `.env` files stay in lab-app secrets, on the host, or in the cloud environment's variables.
- Each app's `app.yaml` is what we apply with the Lab Apps MCP. Check `status` before changing an app,
  in case the live one has moved on. We never change the server by hand: anything outside our apps is a
  request to Home Lab. See [docs/runbooks/deploy.md](docs/runbooks/deploy.md).
- Code that would make sense to anyone with the same printer or slicer belongs in the forks, as an
  upstream contribution. Code that only makes sense for this studio belongs here.

## Licence

Each app folder carries its own licence file. Print, Slice and Model include GPL-2.0 code, so they
are GPL-2.0. Workspace and Browse are MIT. Everything else here is GPL-2.0 ([LICENSE](LICENSE)).

[bambu-printer-mcp]: https://github.com/AdamCoulterOz/bambu-printer-mcp
[OrcaSlicer]: https://github.com/OrcaSlicer/OrcaSlicer
[ha-bambulab]: https://github.com/AdamCoulterOz/ha-bambulab
