# Slice

A hosted OrcaSlicer for 3D Studio: agents open a workspace's models, pick printer, filament and
process presets, slice, and hand verified plates to Print. MCP at `https://mcp.adamcoulter.au/slicer`
(becoming `/slice`).

OrcaSlicer's own MCP server does the slicing; it is part of upstream OrcaSlicer. This app adds the
gateway in front of it: one Orca process per workspace, sign-in behind lab-app, and the export store
that hands plates to Print.

- `gateway/`: the gateway (`gateway.py`, `supervisor.py`, `export_store.py`, `workspace.py` and
  friends), its tests, and the image build files. It came from the OrcaSlicer fork's `deploy/orca`
  with its history. Run its tests with `python3 -m unittest` in that folder; `test_linux_process`
  starts and kills real processes and a D-Bus session bus, and checks the whole machine for
  leftover processes, so run it in a container of its own with `dbus-daemon` (CI does).
- `app.yaml`: the lab-app record, including the agent guide (`mcp.guide`).
- `Dockerfile`: the image lab-app builds. It starts from the `orca-base:a60b71a` image in lab-app's
  registry (a copy of the old slicer image) and adds the gateway files from `REPO` at `REF`, folder
  `DIR` (this repo, `apps/slice/gateway`).

Next: build the base image from an upstream OrcaSlicer build, since Orca's MCP is now upstream.
The `orca-build` workflow (`.github/workflows/orca-build.yml`, run by hand or by an `orca-build-*`
tag) builds the pinned upstream commit with `gateway/build-ci.sh` and publishes the bundle as a
prerelease; `gateway/Dockerfile.release` turns that into a runtime image. The live app moves to it
only after that image is qualified.
