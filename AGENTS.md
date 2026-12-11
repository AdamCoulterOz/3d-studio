# Working in 3D Studio

Start with [README.md](README.md) and [docs/architecture.md](docs/architecture.md).

## Where things go

- One folder per app under `apps/`. An app folder holds everything that app needs: code, tests,
  README, `app.yaml` and `Dockerfile`. An app never reaches into another app's folder.
- Apps talk to each other only through MCP calls (`calls:` in `app.yaml`) and the shared workspace
  folder, as [docs/contracts/](docs/contracts) describes. Change the contract doc in the same PR as
  the code that changes the behaviour.
- `apps/web` is the only app with pages. The others offer JSON APIs it calls, described in
  [docs/contracts/web-apis.md](docs/contracts/web-apis.md). A new screen goes in `apps/web`; what it
  needs from an app goes in that app's API.
- Code two or more apps really share goes in `packages/`. Don't add a package for one user.
- Printer, slicer or Home Assistant work that anyone could use goes to the fork as an upstream
  contribution, not here.
- Design notes describe how things are now. Retired setups go in `docs/history/`.

## Building and testing

- Each app builds and tests on its own, from its folder. TypeScript apps: `npm ci && npm test`.
  Python apps: `pip install -e '.[test]' && pytest`.
- CI runs an app's checks when that app, `packages/` or the workflow changes.
- Each `Dockerfile` downloads this repo at the commit in `REF` and builds only `DIR`. After a change
  merges, set `REF` in that app's `app.yaml` to the merge commit.

## Deploying

- Follow [docs/runbooks/deploy.md](docs/runbooks/deploy.md). Every apply to lab-app needs Adam's OK
  first, each time.
- Keep the X2D in cloud mode, never LAN-only or developer mode. Print sends signed commands, so it
  doesn't need either, and cloud mode keeps Bambu cloud, Bambu Studio and Bambu Handy working. Prepare
  and send prints as separate steps, and check the bed is clear before sending.

## Pull requests

- Self-merge is fine once the Codex review has finished and its findings are fixed.
- Keep PRs to one app or one concern where you can.
- This repo is public: never commit secrets, tokens, access codes or live state.
