# Browse

3D Studio's model search (it began as the separate `model-search-mcp` repo).

One search across **Printables**, **MakerWorld** and **Thingiverse**, as an MCP server for AI agents and a web API for 3D Studio's web app ([`apps/web`](../web)), which draws the Find, Browse, Saved and Sign-ins screens.

- Search all three sites at once, with results mixed so the best hit from each site comes first.
- Full model details: description, author, licence, stats, tags, remix sources, pictures and videos.
- List and download the files: meshes and CAD files, MakerWorld print profiles (3MF projects), G-code and zip packs.
- Read the comments (and MakerWorld ratings).
- Look at the pictures. The MCP returns them as images an agent can see.
- In the web app, each model opens on its AI summary, with a full-screen photo viewer (arrow keys, scroll or swipe) and a Saved list kept on the server.
- Sign in to MakerWorld and Thingiverse from the web app's Sign-ins screen. The service keeps those sessions in a private file on the server.

It talks to each site directly, through the same public APIs their own websites use. There is no third-party index in between.

## What each site needs

| Site | Without signing in | With a sign-in |
|---|---|---|
| Printables | Everything: search, details, files, downloads, comments | Not needed |
| MakerWorld | Search, details, print profile list, comments | Downloads. You sign in with a Bambu Lab account and an emailed 6-digit code. No password is asked for or stored. |
| Thingiverse | Nothing. The API needs a token. | Everything, if Thingiverse lets the request through (see below) |

**Thingiverse and Cloudflare.** Thingiverse puts a Cloudflare bot check in front of its API. Since late 2026, plain requests get a challenge page instead of data, even from a home connection. This service uses the official API with a token from a [Thingiverse developer app](https://www.thingiverse.com/developers), and you can add that token two ways:

1. Paste the app's **App Token** on the Sign-ins screen, or
2. Give the service the app's client id and secret, set the app's callback URL to `<web API address>/auth/thingiverse/callback`, then press **Sign in with Thingiverse**.

If Thingiverse still answers with a bot check, the service reports Thingiverse as `blocked` and carries on with the other two sites. It never tries to get around the check.

## Being a good guest

- Every request carries an honest User-Agent (`model-search-mcp/…`).
- Requests to each host are spaced out (350 ms by default) and capped at 2 at a time. A `429` or `503` gets one polite retry after `Retry-After`.
- Nothing is crawled, cached or re-hosted. The service fetches only what you ask for.
- Licences are shown with every model. What you do with a file is up to you and the licence.

## MCP tools

| Tool | What it does |
|---|---|
| `search_models` | Searches the chosen sites. Returns summaries, a status line for each site, and a `next` cursor. |
| `get_model` | Gets full details by `site` + `id`, or by any model page `url`. When the web page has already made a summary of the model and the listing still matches it, adds it as `saved_summary`, with its `variants`: the distinct versions of the design across every copy, each with its files and print profiles (file ids included). It never makes a new summary, so it never waits on the AI. |
| `list_model_files` | Lists the downloadable files. Each has a `file_id` and `needsSignIn`. |
| `add_to_workspace` | Saves a model's files straight into a 3D Studio workspace's `sources/` folder, recording the model, link and licence in the workspace log. Only offered when `BROWSE_WORKSPACE_ROOT` is set. The web page has the same as an "Add files to workspace" button. |
| `get_download_link` | Gets a fresh direct HTTPS link to one file. |
| `download_file` | Downloads a file through the server and returns it inline (25 MB cap by default), with its SHA-256. |
| `list_comments` | Lists comments and replies, one page at a time. |
| `view_images` | Returns pictures as images, using each CDN's resize so they stay small. Also lists the video links. |
| `site_status` | Shows which sites are signed in, the last error for each, and the address of the Sign-ins screen. |

## Running it

Requires Node 22+.

```sh
npm ci && npm run build
node dist/index.js
```

That starts the MCP at `http://127.0.0.1:3000/mcp` and the web API at `http://127.0.0.1:3001/api/...` (see [the web APIs contract](../../docs/contracts/web-apis.md)). Both listen only on loopback, so neither needs a password. For a local MCP client over stdio, set `MCP_TRANSPORT=stdio`.

### Settings

| Variable | Meaning |
|---|---|
| `MODEL_SEARCH_KEY_FILE` / `MODEL_SEARCH_KEY` | Only for upgrading. Older versions encrypted sign-ins in `sessions.enc` with this key. If it is set and that file is there, it is moved into `sessions.json` once and renamed `sessions.enc.migrated`. Remove the setting afterwards. |
| `MODEL_SEARCH_PLATFORM_AUTH` | Set to `1` when a platform in front does all sign-in and is the only way in. Then an MCP request is let in only if it carries `X-Auth-User` (the platform must strip any copy a caller sends), no bearer is needed, and both listeners default to `0.0.0.0`. |
| `MODEL_SEARCH_STATE_DIR` | Where `sessions.json` (the saved sign-ins, mode `600`), `summaries.json` and `settings.json` live (default `./.state`, or `/state` in the container). |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` / `MCP_HTTP_PATH` | MCP listener (default `127.0.0.1`, `3000`, `/mcp`). `MCP_PORT` also sets the port. |
| `MCP_BEARER_FILE` | File holding the bearer token callers must send. Required when the MCP listens beyond loopback. Meant to be added by a proxy in front that signs callers in. Not needed with `MODEL_SEARCH_PLATFORM_AUTH`. |
| `WEB_HOST` / `WEB_PORT` | Web API listener (default `127.0.0.1`, `3001`). Set `WEB_PORT=0` to turn it off. |
| `MODEL_SEARCH_WEB_URL` | The page people sign in to the model sites on (3D Studio's Sign-ins screen). `site_status` shows it. Defaults to `PUBLIC_URL`. |
| `MODEL_SEARCH_API_URL` (or `PUBLIC_URL`) | This web API's own public address, such as `https://studio.example/browse`. Thingiverse's sign-in comes back to `<this>/auth/thingiverse/callback`. |
| `BROWSE_WORKSPACE_ROOT` | The shared 3D Studio workspaces folder (`/shares/workspaces`). When set, `add_to_workspace` and the page's "Add files to workspace" appear. |
| `BROWSE_MAX_WORKSPACE_FILE_BYTES` | Largest file added to a workspace (default 2 GiB). |
| `THINGIVERSE_CLIENT_ID_FILE` / `THINGIVERSE_CLIENT_SECRET_FILE` | Optional. Turns on the Thingiverse sign-in button. `THINGIVERSE_CLIENT_ID` / `THINGIVERSE_CLIENT_SECRET` work too. |
| `OPENAI_API_KEY_FILE` / `OPENAI_API_KEY` | Optional. An OpenAI API key used for summaries when nobody has signed in with ChatGPT. |
| `MODEL_SEARCH_SUMMARY_MODEL` | Optional. The model for summaries. By default the first model your ChatGPT plan lists. |
| `MODEL_SEARCH_MIN_GAP_MS` / `MODEL_SEARCH_MAX_PER_HOST` | Politeness settings (default `350` ms and `2`). |
| `MODEL_SEARCH_MAX_INLINE_BYTES` / `MODEL_SEARCH_MAX_IMAGE_BYTES` | Size caps for `download_file` and `view_images`. |

### Container

The `Dockerfile` downloads this repo at a commit and builds `apps/browse`:

```sh
docker build --build-arg REF=<commit> -t model-search-mcp apps/browse
docker run -d --name model-search-mcp -u 1000:1000 --read-only \
  -v /path/state:/state \
  -v /path/secrets:/run/model-search:ro \
  -e MCP_BEARER_FILE=/run/model-search/mcp-bearer \
  -e MODEL_SEARCH_WEB_URL=http://your-host:8191 \
  -p 127.0.0.1:8190:3000 -p 8191:3001 \
  model-search-mcp
```

Secret files and the state folder must be owned by UID 1000. Keep secret files at mode `600`.

## Summaries and Sign in with ChatGPT

Summaries use the person's ChatGPT plan through OpenAI's "Sign in with ChatGPT" for open-source tools (a public OAuth client with PKCE, registered on first use). Its redirect must be on `127.0.0.1`, which can't reach a server, so the web page opens the sign-in in a new tab. After approving, that tab lands on an error page at `http://127.0.0.1:1455/auth/callback?…`. Paste that address into the page, and the server finishes the sign-in with the PKCE verifier it kept. The tokens are kept in the private sign-in file and renewed by the server. If no one has signed in, `OPENAI_API_KEY` is used instead.

The web app asks for a model's summary when you open it. The MCP server never makes one: Claude reads the listing and comments itself, and `get_model` passes on a saved summary when there is one. Summaries are saved in `summaries.json` in the state folder and reused until the model's title, description or files list changes.

A summary sorts every copy of a model into variants (for example the original, a remix for another board, a wall-mount version). Each variant has its own details, files and print profiles, and each profile lists its own files. The AI names the listings and files; the server joins those names back to the real listings, so every file keeps its real id and each variant shows its own listings' photos. Files the AI left out still show, under the variant of their listing.

## Security notes

- Saved sign-ins are in one file only the service user can read (mode `600`, in a mode `700` folder). Protect the state folder, and any backup of it, like a password file. MCP clients never see a token. They only see "signed in as …".
- The web API has no sign-in of its own. Keep it on a private network, or put a sign-in proxy in front of it. Every POST needs a custom header and a same-site `Origin`, so another website open in the same browser can't drive it.
- Keep the web API on your LAN or tailnet. Put the MCP behind an authenticating gateway.

## Tests

```sh
npm test           # offline unit tests
npm run test:live  # small live checks against Printables and MakerWorld
```

## Licence

MIT
