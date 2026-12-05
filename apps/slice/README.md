# Slice

A hosted OrcaSlicer for 3D Studio: agents open a workspace's models, pick printer, filament and
process presets, slice, and hand verified plates to Print. MCP at `https://mcp.adamcoulter.au/slicer`
(becoming `/slice`).

OrcaSlicer's own MCP server does the slicing; it is part of upstream OrcaSlicer. This app adds the
gateway in front of it: one Orca process per workspace, sign-in behind lab-app, and the export store
that hands plates to Print.

**Moving in:** today `Dockerfile` builds on a copy of the old slicer image (`orca-base:a60b71a`) and
adds the gateway files from the OrcaSlicer fork's `deploy/orca` at `REF`. The gateway, its tests and
its build move into this folder next, built on an upstream OrcaSlicer Linux release instead.

- `app.yaml`: the lab-app record, including the agent guide (`mcp.guide`).
- `Dockerfile`: the image lab-app builds.
