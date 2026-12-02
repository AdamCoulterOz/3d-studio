# 3D printing setup

Adam's own 3D printing deployment. The products live in their own forks; this repo
holds only the parts that are specific to this house: hostnames, paths, entity
names, dashboards, automations and agent config.

| Product (fork) | What it does | Deployed as |
|---|---|---|
| [bambu-printer-mcp](https://github.com/AdamCoulterOz/bambu-printer-mcp) | Printer control, print queue, shared files (MCP server) | `bambu-printer-mcp` container on ZimaOS |
| [OrcaSlicer](https://github.com/AdamCoulterOz/OrcaSlicer) (`deploy/orca` on `codex/hosted-orca-mcp`) | Hosted slicer (MCP server) | `orca-slicer` container on ZimaOS |
| [ha-bambulab](https://github.com/AdamCoulterOz/ha-bambulab) | Home Assistant integration | custom component in the `homeassistant` container |

## What's here

- [`home-assistant/`](home-assistant/) — filament drying package, the 3D Printers and Filament Drying dashboards, and the printer alert automation.
- [`zimaos/`](zimaos/) — compose templates for the printer and slicer containers, the OAuth gateway that sits in front of both, and the Caddy site block.
- [`agents/3d-printing-plugin/`](agents/3d-printing-plugin/) — the Claude / Codex "3D Printing" plugin: the `3d-printing` skill and the MCP connector config.
- [`cloud-env/`](cloud-env/) — setup, startup and cleanup scripts for the Claude cloud environments (Default and BambuLab).
- [`tools/`](tools/) — small helpers: read or save an HA dashboard over the websocket API, through Tailscale.

## Where things run

- **ZimaOS** (`zimaos` on Tailscale): printer service on `127.0.0.1:8189`, Orca on a private Unix socket,
  OAuth gateway on `127.0.0.1:8188`, all behind Caddy at `https://mcp.adamcoulter.au/3d-printing`
  (printer) and `/3d-printing/slicer` (slicer).
- **Home Assistant**: same host, `http://192.168.0.134:8123` on the LAN.
- **Printers**: X2D (default) at `192.168.0.126`, A1 at `192.168.0.171`.

## Rules

- **No secrets in Git.** Tokens, access codes, signing material, account state and `.env` files stay on
  the host or in the cloud environment's variables. Templates end in `.example`.
- The live CasaOS compose files and launch scripts on ZimaOS are the source of truth for what is running.
  The files here are templates and copies; check the live side before changing it.
