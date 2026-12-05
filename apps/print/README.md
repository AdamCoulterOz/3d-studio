# Print

Runs the home Bambu printers (X2D and A1) for 3D Studio: status, camera, AMS and drying, the print
queue, and printing. MCP at `https://mcp.adamcoulter.au/printer` (becoming `/print`).

Print is built on the [bambu-printer-mcp](https://github.com/AdamCoulterOz/bambu-printer-mcp) fork,
which holds the printer engine: account sign-in, signed controls, camera, several named printers.

**Moving in:** today `Dockerfile` still builds the whole fork at `REF`, including the hosted parts
(lab-app sign-in, uploads, the shared file store, the print queue and its Home Assistant feed, AMS
keep-dry). Those parts move into this folder next; the fork then keeps only the engine, which this
app installs at a pinned commit.

- `app.yaml`: the lab-app record, including the agent guide (`mcp.guide`).
- `Dockerfile`: the image lab-app builds.
