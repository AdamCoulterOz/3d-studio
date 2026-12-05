# Web

3D Studio's web app: the one page people open, at `https://studio.adamcoulter.au/`. It draws every
screen in the browser (workspaces, a workspace's overview, Find, Design, Slice, Print, Browse,
Saved, Printers, Sign-ins) from the other apps' APIs. What it calls and what comes back is in
[the web APIs contract](../../docs/contracts/web-apis.md).

There is no build step and no framework: `public/` holds plain ES modules and CSS, and the small
server in `src/` only serves those files.

| Where | What |
|---|---|
| `public/app.js` | The router and the frame around every screen (top bar, workspace switcher, step bar). |
| `public/state.js` | What the page knows: the workspace list, the open workspace, the printers. |
| `public/lib.js` | Small helpers, and `api()`, which sends the page's header and handles "sign in again". |
| `public/views/` | One file per screen. |
| `public/studio.css` | The look: colours for light and dark (it follows the system), and the layout for phone, tablet and desktop. |

## Run

```sh
npm ci && npm test
STUDIO_DEV_APPS="workspace=http://127.0.0.1:3101,browse=http://127.0.0.1:3111,model=http://127.0.0.1:3121,print=http://127.0.0.1:3131" \
WEB_PORT=3200 node dist/index.js
```

`STUDIO_DEV_APPS` is for work on your own computer: it sends `/<app>/...` to apps you run locally,
the way lab-app does on the real site. Leave it unset when deployed.

Settings: `WEB_PORT` (default 3001), `WEB_HOST` (default `0.0.0.0`), `STUDIO_DEV_APPS`.

The 3D view loads Google's `<model-viewer>` from its CDN when the Design screen is first opened.
