# 3D printing setup

Adam's own 3D printing deployment. The products live in their own forks; this repo
holds only the parts that are specific to this house: hostnames, paths, entity
names, dashboards, automations and agent config.

| Product (fork) | What it does | Deployed as |
|---|---|---|
| [bambu-printer-mcp](https://github.com/AdamCoulterOz/bambu-printer-mcp) | Printer control, print queue, shared files (MCP server) | lab-app app `printer` |
| [OrcaSlicer](https://github.com/AdamCoulterOz/OrcaSlicer) (`deploy/orca` on `codex/hosted-orca-mcp`) | Hosted slicer (MCP server) | lab-app app `slicer` |
| [model-search-mcp](https://github.com/AdamCoulterOz/model-search-mcp) | Model search across Printables, MakerWorld and Thingiverse (MCP server and web page) | lab-app app `models` |
| [ha-bambulab](https://github.com/AdamCoulterOz/ha-bambulab) | Home Assistant integration | custom component in the `homeassistant` container |

## What's here

- [`home-assistant/`](home-assistant/) — filament drying package, the 3D Printers and Filament Drying dashboards, and the printer alert automation.
- [`lab-app/`](lab-app/) — the app records (`app.yaml` and Dockerfile) for the printer, slicer and models apps on Home Lab's lab-app platform, and how to update them. Each app's `mcp.guide` is its agent guide: lab-app publishes the three together as the "3D Printing" Claude / Codex plugin (`plugin.yaml`) and updates it on every apply.
- [`cloud-env/`](cloud-env/) — setup, startup and cleanup scripts for the Claude cloud environments (Default and BambuLab).
- [`entra/`](entra/) — a record of the retired "Bambu MCP Gateway" Entra app, which this project still owns.
- [`tools/`](tools/) — small helpers: read or save an HA dashboard over the websocket API, through Tailscale.

## Where things run

- **lab-app** (Home Lab's app platform on ZimaOS): runs all three services and signs callers in.
  Home Lab owns lab-app, Caddy, sign-in, DNS and the router; we only send app records.
  - Printer: MCP at `https://mcp.adamcoulter.au/printer`. File uploads go through lab-app's
    uploads (`https://lab-app.adamcoulter.au/uploads/...`), which call the printer back.
  - Slicer: MCP at `https://mcp.adamcoulter.au/slicer`. No web page.
  - Models: MCP at `https://mcp.adamcoulter.au/models`, web page at `https://models.adamcoulter.au`.
  - The old containers, the OAuth gateway and the `/3d-printing` routes were removed on 2026-12-03/04.
- **Home Assistant**: also on ZimaOS (its own container, not on lab-app), `http://192.168.0.134:8123` on the LAN.
- **Printers**: X2D (default) at `192.168.0.126`, A1 at `192.168.0.171`.

## Rules

- **No secrets in Git.** Tokens, access codes, signing material, account state and `.env` files stay on
  the host, in lab-app secrets (`set_secret`) or in the cloud environment's variables.
- The app records in `lab-app/` are what we apply with the Lab Apps MCP. Check `status` there before
  changing an app, in case the live one has moved on. We never change the server by hand; anything
  outside our apps is a request to Home Lab.
