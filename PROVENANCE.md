# Hosted Orca MCP packaging provenance

This directory packages the exact OrcaSlicer source merge
`b1b1fb328d66a3f7f48110dd7612f8592179a6d0`, whose source tree is
`14e2e8cd7fec8600577ff4374a44a872a3ec0a66`.  It has parents
`6b79a61ff323a03f67c5778a00019f6744986389` (OrcaSlicer main) and
`bff0641b288acc115b5ee8cb36e2f5568b855f28` (the Orca MCP branch).

`build-ci.sh` and `build-source.Dockerfile` fetch that retained commit from this
fork and verify its tree. The build keeps a real detached Git checkout because
Orca's dependency CMake logic requires Git and selects patch paths from
repository-aware state. It still compiles the reviewed source content rather
than reconstructing the merge in an unrelated repository.

The Python gateway, workspace, export-store and qualification helpers were
ported from the hosted deployment packaging in
`AdamCoulterOz/bambu-printer-mcp`.  They are independent gateway/runtime code,
communicate with Orca only through its local MCP/GUI IPC boundary, and are
licensed under GPL-2.0-only; the complete corresponding license is
`LICENSE.gateway.txt`.  OrcaSlicer itself retains its upstream license in the
source tree and copied build bundle.

No credentials, workspace state, private profiles, artifacts, release archives
or container images are included here.
