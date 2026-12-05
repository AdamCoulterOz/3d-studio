# @studio/workspace-store

The shared 3D Studio workspace folder, as [docs/contracts/workspaces.md](../../docs/contracts/workspaces.md)
describes it: workspace IDs and safe paths, listing workspaces and files, adding a file (temporary
file, then a link that never overwrites, then a log line), and reading the shared log.

Used by the Workspace and Browse apps. Each app depends on it as
`"@studio/workspace-store": "file:../../packages/workspace-store"` with `install-links=true` in its
`.npmrc`, so npm installs a built copy, not a link, and the app's image needs nothing outside its folder
at run time. The package builds itself (`prepare`) with its own dev tools, so run `npm ci` here first:

```sh
npm ci && npm test          # here
cd ../../apps/browse && npm ci && npm test
```

After changing it, run `npm ci` again in each app that uses it to pick up the new copy.
