#!/usr/bin/env node
// 3D Studio's web app. It serves the files in public/ and nothing else: every
// screen is drawn in the browser from the other apps' APIs, which lab-app
// routes on the same site (/workspace, /browse, /model, /slice, /print).
//
// For work on your own computer, STUDIO_DEV_APPS sends those paths to apps you
// run locally: STUDIO_DEV_APPS="workspace=http://127.0.0.1:3101,browse=http://127.0.0.1:3102".

import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json",
};

// The page loads <model-viewer> from Google's CDN (see public/views/design.js) and shows photos from the model sites.
const CSP = [
  "default-src 'self'", "img-src * data: blob:", "media-src *", "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'wasm-unsafe-eval' https://ajax.googleapis.com", "connect-src 'self' data: blob: https://www.gstatic.com",
  "frame-src https://www.youtube-nocookie.com https://player.vimeo.com", "worker-src 'self' blob:", "frame-ancestors 'none'", "base-uri 'none'",
].join("; ");

export function parseDevApps(text: string | undefined): Map<string, URL> {
  const out = new Map<string, URL>();
  for (const part of (text ?? "").split(",")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    if (/^[a-z][a-z0-9-]*$/.test(name)) out.set(name, new URL(part.slice(i + 1).trim()));
  }
  return out;
}

export function createHandler(opts: { publicDir: string; devApps?: Map<string, URL> }) {
  const root = path.resolve(opts.publicDir);
  const devApps = opts.devApps ?? new Map<string, URL>();

  // Like lab-app: the app's name is taken off the path and sent as X-Forwarded-Prefix, and the Host stays the page's
  // (the apps compare it with the Origin before they accept a change).
  function proxy(req: IncomingMessage, res: ServerResponse, name: string, target: URL, rest: string) {
    const out = httpRequest(
      { hostname: target.hostname, port: target.port, path: rest, method: req.method, headers: { ...req.headers, "x-forwarded-prefix": "/" + name } },
      (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); },
    );
    out.on("error", () => { if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: `The ${name} app is not running.` })); else res.destroy(); });
    res.on("close", () => out.destroy());
    req.pipe(out);
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://local");
    } catch {
      return void res.writeHead(400).end("Bad request");
    }
    let p: string;
    try {
      p = decodeURIComponent(url.pathname);
    } catch {
      return void res.writeHead(400).end("Bad request");
    }
    if (p === "/healthz") return void res.writeHead(200).end("ok");

    const first = /^\/([a-z][a-z0-9-]*)(\/.*)?$/.exec(p);
    const target = first && devApps.get(first[1]);
    if (first && target) return proxy(req, res, first[1], target, (url.pathname.slice(first[1].length + 1) || "/") + url.search);

    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end("Method not allowed");
    if (p === "/") p = "/index.html";
    // Only plain names under public/: no dot files, no climbing out.
    if (!/^(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/.test(p)) return void res.writeHead(404).end("Not found");
    const file = path.join(root, p);
    if (!file.startsWith(root + path.sep)) return void res.writeHead(404).end("Not found");
    let body: Buffer;
    try {
      body = await fs.readFile(file);
    } catch {
      return void res.writeHead(404).end("Not found");
    }
    res.writeHead(200, {
      "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "content-length": String(body.length),
      // Always ask again, so a new deploy shows at once; the files are small.
      "cache-control": "no-cache",
      "content-security-policy": CSP,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const port = Number(env.WEB_PORT ?? 3001);
  const host = env.WEB_HOST ?? "0.0.0.0";
  const devApps = parseDevApps(env.STUDIO_DEV_APPS);
  createServer(createHandler({ publicDir: env.STUDIO_PUBLIC_DIR ?? path.join(here, "..", "public"), devApps }))
    .listen(port, host, () => console.error(`studio-web on http://${host}:${port}/${devApps.size ? ` (dev apps: ${[...devApps.keys()].join(", ")})` : ""}`));
}
