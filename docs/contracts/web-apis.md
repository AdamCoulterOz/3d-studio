# The web app and the apps' web APIs

3D Studio has one web app, [`apps/web`](../../apps/web). It draws every screen in the browser. The
other apps have no pages of their own: each one offers a small JSON API, and the web app calls them.
Screens that need two apps at once (a workspace's overview, adding a found model to a workspace,
the print queue for one job) are put together in the browser.

Change this page in the same PR as any change to an API or to how the web app uses it.

## Addresses

Everything is on one site, `https://studio.adamcoulter.au`, behind one sign-in.

| Path | Goes to | lab-app interface |
|---|---|---|
| `/` | the web app (`studio-web`) | `web`, site path `/` |
| `/workspace/...` | Workspace | `api`, site path `/workspace` |
| `/browse/...` | Browse | `api`, site path `/browse` |
| `/model/...` | Model | `api`, site path `/model` |
| `/print/...` | Print | `api`, site path `/print` |

lab-app removes the first path part before the request reaches the app, so the page calls
`/workspace/api/workspaces` and Workspace sees `/api/workspaces`. Slice has no web API yet: the Slice
screen reads the sliced plates from the workspace's `slice/` folder through Workspace.
A plate's preview (`#/w/<id>/slice/<plate file>`) is made in the browser from that same file: the page
downloads the `.gcode.3mf` through Workspace's `file` call, unzips it, and reads the print moves from
`Metadata/plate_<N>.gcode`, the filaments and totals from `Metadata/slice_info.config` and the settings
from `Metadata/project_settings.config`. No app parses G-code for the page.

The web app's routes are all after the `#`, so they never clash with these paths:
`#/` (workspaces), `#/w/<id>` (overview), `#/w/<id>/find`, `#/w/<id>/design[/<name>]`,
`#/w/<id>/slice[/<plate file>]`, `#/w/<id>/print`, `#/browse`, `#/saved`, `#/printers`, `#/settings`. Links the
MCP tools give to people (`web_url`, `viewer_url`) point at these.

## Rules every API follows

- **Sign-in.** lab-app signs the person in for the whole site. A call with no session gets
  `401 {"error": "sign_in_required", "sign_in": "/oauth2/start"}`. The page then remembers where the
  person was and sends the browser to `/oauth2/start?rd=<path>`.
- **Changes need the page's header.** Every request that changes something must carry
  `x-studio: 1` (Browse also accepts its older `x-requested-with: model-search`) and come from the
  same site, so another website open in the same browser can't make it.
- **Errors** are JSON with a `message` or `error` written for a person. The page shows it as it is.
- **No file bytes through the page** except downloads and uploads the person asks for, and a plate the person opens to preview. Apps pass a
  workspace ID and a path, as in [workspaces.md](workspaces.md).

## Workspace (`/workspace`)

| Call | What it does |
|---|---|
| `GET /api/workspaces` | Every workspace: `id`, `name`, `notes`, `created`, `updated`, `counts {sources, designs, plates}`, `cover` (a picture path or null). |
| `POST /api/workspaces` `{name, notes?}` | Creates one. |
| `GET /api/w/<id>` | One workspace with its files (path, size, SHA-256, where each came from) and its log. |
| `GET /api/w/<id>/file?path=` | One file's bytes (`&download=1` to save it). |
| `POST /api/w/<id>/upload?name=` | Saves the request body into `sources/`. |
| `POST /api/w/<id>/remove` `{path}` | Deletes a file in `sources/`. |
| `POST /api/w/<id>/rename` `{name?, notes?}` | Changes the name or notes. |

## Browse (`/browse`)

Search (`/api/search`), a model (`/api/model`), its files, comments and downloads (`/api/files`,
`/api/comments`, `/api/download`), same-model matches (`/api/match`, `/merge`, `/split`), summaries
(`/api/summary`), the Saved list (`/api/saved`), adding a model's files to a workspace
(`/api/workspaces`, `/api/workspace/add`), and the sign-ins the service keeps (`/api/status`,
`/api/chatgpt/*`, `/api/makerworld/*`, `/api/thingiverse/token`, `/api/signout`). Thingiverse's
sign-in leaves through `/auth/thingiverse/start` and comes back to `/auth/thingiverse/callback`,
which sends the browser to the web app with a message for the Sign-ins screen (`/#notice=...`).
The shapes are in [`apps/browse/src/web.ts`](../../apps/browse/src/web.ts).

`POST /api/summary?keys=site:id,...` (up to 16 copies of one model) answers with the AI's `summary`
plus `variants`: the summary's variants joined to the real listings by the server. Each variant has
`name`, `summary`, `best_for`, `recommended`, `details` (label and value), `hardware`, `watch_outs`,
`listings` (site, id, url, title, author), `photos` (its listings' photos, then its profiles'),
`files` and `profiles`. A file entry is `{site, model_id, file, purpose, needed, notes}`, where `file`
is the listing's own file (with the `id` that `/api/download` and `/api/workspace/add` take). A
profile has `name`, `site`, `model_id`, the printer, material, layer height, print time, filament
and plates, `also_fits` and `plate_list` (MakerWorld plates: number, name, picture, objects), and its
own `files`. Every listing and file shows up in some variant, even ones the AI left out. The
summary's shape is in [`apps/browse/src/summary-schema.ts`](../../apps/browse/src/summary-schema.ts)
and the join in [`apps/browse/src/variants.ts`](../../apps/browse/src/variants.ts).

## Model (`/model`)

| Call | What it does |
|---|---|
| `GET /api/w/<id>/designs` | The workspace's designs: name, parameters, sizes, checks, renders, when built. |
| `GET /api/w/<id>/object?name=` | A design's GLB for the 3D view, in millimetres with Y up (CAD Z): faces in one tone or in the part's own colour, edges as thin bars under the material named `edges`. A mesh design gets its sharp creases as edges. |
| `GET /api/w/<id>/snap?name=` | What a measurement can snap to, in the GLB's coordinates: `vertices` as `[x, y, z]` and `edges` as straight pieces `[x1, y1, z1, x2, y2, z2]`. Both are empty for a model too big to send. |
| `GET /api/w/<id>/updates` | An event stream (`text/event-stream`): one event each time a design is built. The page reconnects by itself. |

## Print (`/print`)

| Call | What it does |
|---|---|
| `GET /api/printers` | Every printer: `id` (serial), `name`, `model`, `state` (`printing`, `paused`, `ready`, `finished`, `error`, `offline`), `job {name, workspace, path, percent, minutes_left, layer, layers}` or null, `nozzle_c`, `bed_c`, `trays [{color, material, name}]`, `camera` (true when a picture can be asked for). |
| `GET /api/queue[?workspace=<id>]` | Every queued job in order: `id`, `printer_id`, `printer`, `name`, `workspace`, `path`, `copy`, `quantity`, `minutes`, `state` (`waiting`, `held`, `needs_setup`, `starting`, `printing`, `failed`), `detail`, `needs` (what to do at the printer first), `percent`, `can` (which of `confirm`, `pause`, `resume` the page may offer) and `revision`. |
| `POST /api/printers/<serial>/queue/confirm` `{revision}` | "The printer is ready": starts the job at the front. |
| `POST /api/printers/<serial>/queue/pause` or `/resume` `{revision}` | Holds or releases that printer's queue. A print already running carries on. |
| `GET /api/printers/<serial>/camera.jpg` | The camera's latest picture as a JPEG, at most 10 seconds old. Read through the Bambu account first (works in cloud mode), then over the home network. `404 no_picture` when the printer gives none. `PRINT_WEB_CAMERA=0` turns the camera off. |

The three presses go through the same queue dispatcher as Home Assistant's buttons, with the
`revision` the page was showing. If the queue has changed since, the press is refused with `409` and
the reason, and the page reloads the queue. The page can never add a job, change a file or skip a
check: adding to the queue stays with the MCP tools. A job remembers its workspace when `queue_add`
is given `studio_workspace` (the Workspace app's ID) and `studio_path` (the plate's path in it), which is also where Print copies the plate from; that is how the Print screen of a workspace finds its jobs.
