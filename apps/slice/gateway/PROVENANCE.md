# Hosted Orca MCP packaging provenance

This directory packages upstream OrcaSlicer at the pinned commit
`e20db290c41acd72df61a58591706f24c2b05640` (main), whose source tree is
`f06667f4a8f7035d7d5098e224ebf5d5f2dc0d57`; Orca's MCP is part of upstream main.
The orca-base image the live app runs on was built earlier from the fork merge
`b1b1fb328d66a3f7f48110dd7612f8592179a6d0` (OrcaSlicer main `6b79a61` plus the MCP
branch `bff0641`); that fork has been deleted.

`build-ci.sh` and `build-source.Dockerfile` fetch the pinned commit from upstream
OrcaSlicer and verify its tree. The build keeps a real detached Git checkout because
Orca's dependency CMake logic requires Git and selects patch paths from
repository-aware state. 

The Python gateway, workspace, export-store and qualification helpers were
ported from the hosted deployment packaging in
`AdamCoulterOz/bambu-printer-mcp`.  They are independent gateway/runtime code,
communicate with Orca only through its local MCP/GUI IPC boundary, and are
licensed under GPL-2.0-only; the complete corresponding license is
`LICENSE.gateway.txt`.  OrcaSlicer itself retains its upstream license in the
source tree and copied build bundle.

No credentials, workspace state, private profiles, artifacts, release archives
or container images are included here.
