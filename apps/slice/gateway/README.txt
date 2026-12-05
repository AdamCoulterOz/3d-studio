Note (3D Studio): this folder came from the OrcaSlicer fork's deploy/orca, with its
history. The fork has since been deleted: Orca's MCP is in upstream OrcaSlicer main,
so the from-source build now pins upstream OrcaSlicer commit
`e20db290c41acd72df61a58591706f24c2b05640` (main, 2026-12-04). That pin has not been
built or qualified yet; the live Slice app still runs on the orca-base image built from
the earlier fork merge `b1b1fb328d`. No workflow in this repository runs build-ci.sh or
publishes orca-build-* releases yet, so Dockerfile.release has no release to fetch until one does.

Hosted OrcaSlicer MCP runtime

This directory packages the Linux amd64 / Ubuntu 24.04 hosted runtime around
the pinned upstream Orca source commit `e20db290c41acd72df61a58591706f24c2b05640`
(tree `f06667f4a8f7035d7d5098e224ebf5d5f2dc0d57`).  It uses Orca's dependency
installer and AppImage build with two compiler jobs. Build memory, disk and
duration have not been remeasured on this fork.

The fork owns only this deployment packaging and its gateway. It does not alter
Orca's slicer source or profiles. `PROVENANCE.md` identifies the source merge
and the separately licensed gateway files. The upstream Orca license remains
with the source tree and generated bundle; `LICENSE.gateway.txt` carries the
GPL-2.0-only license for the Python gateway/runtime helpers.

To run the build on `codex/hosted-orca-mcp`, deliberately push an
`orca-build-*` tag at the reviewed packaging commit. GitHub's manual workflow
control is available if the workflow is present on the default branch.
Verify the bundle's external SHA-256 before building or deploying its runtime
image.

The Orca GUI uses a private Xvfb display and the upstream harness. Docker
network_mode: none leaves the upstream HTTP server on its own loopback and
prevents network access to printers and cloud services. The local gateway
exposes a Unix socket in a private host bind mount for an authorized proxy.
No printer credentials, printer-MCP signing material, cloud account or printer
network are mounted or supplied. Runtime profile synchronisation and plugin
downloads are unavailable with this isolation. No TCP socket is published.

Workspace IDs coordinate projects for trusted agents of one authenticated operator;
they are not a hostile-tenant security boundary. Gateway OAuth/bearer authentication
identifies the operator, and network isolation prevents direct printer egress.
Without ORCA_ARTIFACT_GROUP_GID, the export folder must be setgid and its group is used.
ORCA_STATE_ROOT (default /home/orca) and ORCA_ARTIFACT_ROOT (default
/artifacts) move the private state and artifact roots, for a platform that keeps
all state in one data folder. /artifacts can then be a symlink to the new
artifact root, so the paths agents export to stay the same.
The full upstream scripting, file, CAD and GUI tools remain available.

The proxy must authenticate clients, forward the exact configured Host and
path /3d-printing/slicer, and replace Authorization with Orca's separate private
64-character lowercase hex bearer token. The same token is read from a 0600
file owned by UID 10001, mounted read-only into the container. The gateway
rejects Origin headers and does not emit CORS headers. It makes a single upstream
request, and an upstream failure can leave an operation's outcome unknown.

The socket defaults to mode 0600 and the container user owns it. To share with
the proxy, configure a shared primary group and set ORCA_SOCKET_MODE=0660;
ensure the socket directory is private, writable by UID 10001, and accessible
only to that trusted group. File ownership is a host deployment responsibility.
The gateway holds an exclusive lock in the socket directory before probing Orca;
another instance sharing that directory fails startup without replacing its socket.
Keep the private lock file in place across restarts so stale sockets can be recovered.
The separate /artifacts mount stores workspace outputs under /artifacts/<workspace_id>; share only necessary artifact files with the printer service, never the private state directory. The state directory is private and owned by UID 10001. Its contents include
upstream credentials and discovery metadata: do not expose it to the proxy.

A startup probe starts and stops Orca to cache metadata. During a job, call
workspace_create, then workspace_open with its workspace_id, and pass that ID to every native tool, then wait for jobs,
export artifacts and call workspace_close. On a new workspace, workspace_open's optional printer_model
(the printer service's model id, such as x2d or a1) and nozzle (default 0.4) pick the printer preset the
profile starts on, so a job for any printer on the account starts on that printer; without them it starts on
the X2D 0.4 nozzle, and a workspace opened before keeps its own printer. A normal close attempts a versioned checkpoint and reopening uses the last verified checkpoint. An unclean stop or failed checkpoint marks the workspace as requiring recovery; retained files are not an automatic project restore. An isolated actual-image trial verified checkpoint and same-ID restore; the managed service is deployed. The default idle expiry is 900 seconds
and hard lifetime is 14400 seconds; ORCA_IDLE_SECONDS and ORCA_HARD_SECONDS
configure them (hard maximum 86400 seconds). On end or expiry the server revokes
active worker access and stops the child before another workspace can start. Unfinished
operations have unknown outcomes and are never replayed. Output files, checkpoints and each workspace profile remain on disk until the operator removes them; no automatic retention cleanup is implemented. A lost workspace_create reply can leave an unclaimed cold directory, but cannot start or monopolize the worker. A read-only profile template may be
mounted separately and supplied via ORCA_PROFILE_TEMPLATE; it is copied per job.

Current upstream MCP names `app_wait`, `app_state`, `project_save`,
`project_open`, `project_export`, `plate_slice` and `plate_slice_stats` replace
the earlier `wait`, `get_app_state`, `save_project`, `open_files`, `export`,
`slice` and `get_slice_stats`. Fresh callers discover and use the catalog that
the running image advertises. To let a client with a cached earlier catalog
continue through an upgrade, the gateway translates only the equivalent old
forms: a single explicitly project `open_files` path, `slice.plate` to
`plate_slice.plates`, and the otherwise schema-identical calls. It validates an
incoming modern `Mcp-Name` before replacing it. Multi-file/automatic imports
and every other renamed command remain native-schema operations rather than
guessed compatibility behavior.

Do not deploy until reservation and shutdown behavior, image build, and network
isolation have been independently verified on the target host.
The generic upstream tools include script/GUI and print-host operations, so the
network restriction is an essential boundary, not merely a configuration aid.
The gateway makes no claim that a shared project can safely serve concurrent jobs.

Run offline mock checks: python3 -m unittest -v test_gateway.py test_workspace.py test_protocol.py
These exercise no Orca executable. They do not verify Docker, Linux library
compatibility, network isolation, upstream MCP, actual X2D slicing, export, or
physical printing. An isolated X2D slice and exported artifact inspection passed; these mock checks
alone do not establish production readiness.

Runtime image from the separately built CI artifact:

1. Verify the external archive SHA-256 supplied with the CI artifact before
   extraction. The archive must come from the accepted source/build revision.
2. In an otherwise empty runtime build context, copy this directory's Dockerfile.runtime,
   .dockerignore, gateway.py, supervisor.py, workspace.py, protocol.py,
   orca_backend.py, export_store.py, verify_bundle.py and the required
   `orca-session` launcher. Extract the verified artifact beneath
   bundle/. Bundle contents must include build/OrcaSlicer_Linux_V*.AppImage,
   tools/mcp/, LICENSE.txt, ORCA_COMMIT,
   ORCA_SOURCE_TREE, BUILD_REPOSITORY_COMMIT and SHA256SUMS.
3. Build with: docker build --platform linux/amd64 -f Dockerfile.runtime .
   The image verifies the upstream source commit and complete file manifest
   before extracting the AppImage. The external archive hash must be checked
   separately; matching hashes do not by themselves establish publisher identity.

`qualification/README.txt` retains public-safe evidence for an earlier
historical artifact. It is not evidence for a bundle rebuilt from this source
merge. Do not copy local state paths, receipts, profiles, credentials or
binaries into this repository.

The Linux lifecycle fixtures launch dummy Python processes, not Orca. The final
isolated Linux suite passed all 56 tests as UID 10001 without network, including
real ESRCH and forced process-group termination. Separately, the uninstrumented
image completed two clean closes and a same-ID restore with the test cube and
presets. An earlier false close remains unexplained because its errno was not
captured. These results do not establish deployed OAuth or user-client access.

Shared workspace file exchange candidate
----------------------------------------
The operator may configure a data-only Node store and Orca export outbox. Create
one workspace ID on either MCP and cold-attach the same ID on the other; their
ledgers remain independent. Closing Orca releases the GUI without deleting the
project or staged files. These IDs coordinate one trusted operator and are not
hostile-tenant boundaries. The Node publisher owns incoming and published files;
mount only its published subtree read-only into Orca at the same absolute path.
Mount the separate outbox read-write for Orca and read-only for Node, also at
matching absolute paths. Configure a dedicated supplementary artifact group on
both containers; the proposed GID 10002 must be checked by infrastructure.
Data directories use 2750 and files 0440. Never share either service's private
home, secrets, printer signing counter or Orca IPC group. Orca retains network
isolation and does not receive printer credentials.

Native Orca calls use the opened workspace ID. For a selected set of printable
plates, use workspace_export_print_plates: it invokes Orca export separately
for each zero-based source plate, waits for idle after every export, verifies
the archive has exactly that source plate's G-code and matching nonempty
filament IDs, and publishes each successful archive. It returns source plate
index, the same zero-based artifact plate index for printer inspection, and one
immutable receipt per success; malformed plates are explicit failures.
The pinned native Orca service caps each wait at 50 seconds; the control exposes
that same maximum rather than issuing an invalid native wait request.
If Orca cannot prove an export settled, or the bounded 105-second composite
request deadline is reached, it does not start later requested plates. The
control does not inspect, upload or dispatch a print. The lower
level path remains available: export to `/artifacts/<workspace_id>/<filename>`
then publish it using workspace_publish_file with only `<filename>` as
`relative_path`; the publish operation cannot read a private project,
checkpoint or arbitrary server path. Adopt a receipt with
workspace_adopt_export on Node; use the returned file_path for existing
inspection and dispatch gates.
Outbox deletion requires an explicit matching-hash request and leaves the
original workspace file intact. No completed workspace or artifact is deleted
automatically. The managed deployment uses these data-only mounts; an actual user-client
attachment handoff remains to be verified.

Platform sign-in
----------------
A platform that signs callers in itself (such as one that sends X-Auth-User)
can reach the gateway over TCP instead of the Unix socket. Set
ORCA_GATEWAY_PLATFORM_AUTH=1, ORCA_GATEWAY_LISTEN (default 0.0.0.0:3000) and
ORCA_GATEWAY_PATH (default /mcp). The gateway then needs no bearer token file
and checks Host only when ORCA_GATEWAY_HOST is set. It admits a request that
carries exactly one nonempty X-Auth-User, limited to the comma-separated
ORCA_GATEWAY_PLATFORM_USERS when that is set. Only the platform may be able to
reach that port. Orca then has whatever network the platform gives it, so the
network_mode: none boundary above no longer applies unless the platform blocks
egress.
Dockerfile.release builds the same runtime image from a bundle published as a
GitHub release instead of one placed under bundle/. Pushing an orca-build-*
tag runs the bundle build and publishes orca-dev-linux-amd64.tar.gz with its
SHA-256 as a prerelease of that tag. Build with build args BUNDLE_TAG and
BUNDLE_SHA256 (the release's .sha256 value); the hash is checked before the
same bundle verification as Dockerfile.runtime. ARTIFACT_ROOT, when not
/artifacts, makes /artifacts a link to it.
