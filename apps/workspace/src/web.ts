// The web API behind 3D Studio's pages (apps/web draws them): list workspaces,
// read one with its files and log, download, upload, create, rename, delete a
// source file. lab-app's sign-in sits in front of it. Changes must also carry a
// custom header and a same-site Origin, so another site open in the same
// browser can't make them.

import { constants as C } from "node:fs";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { WorkspaceError, safeFileName, type FileInfo, type WorkspaceStore } from "@studio/workspace-store";

const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const PLATE = /\.(3mf|gcode)$/i;

/** What the workspace list shows for one workspace: how far the job has got, and a picture for its card. */
export function summarise(files: FileInfo[]): { counts: { sources: number; designs: number; plates: number }; cover?: string } {
  const designs = new Set<string>();
  let sources = 0, plates = 0, render: FileInfo | undefined, picture: FileInfo | undefined;
  for (const f of files) {
    if (f.path.startsWith("sources/")) {
      sources++;
      if (IMAGE.test(f.path) && (!picture || f.modified > picture.modified)) picture = f;
    } else if (f.path.startsWith("slice/")) {
      if (PLATE.test(f.path)) plates++;
    } else {
      const m = /^design\/([^/]+)\/(.+)$/.exec(f.path);
      if (!m) continue;
      designs.add(m[1]);
      // The newest design's perspective render is the best picture of the job.
      if (m[2] === "renders/perspective.png" && (!render || f.modified > render.modified)) render = f;
    }
  }
  return { counts: { sources, designs: designs.size, plates }, cover: (render ?? picture)?.path };
}

const TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8", ".py": "text/plain; charset=utf-8", ".json": "application/json",
};

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

function sameSite(req: IncomingMessage): boolean {
  if (req.headers["x-studio"] !== "1") return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers["x-forwarded-host"] ?? req.headers.host;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

async function readJson(req: IncomingMessage, max = 16384): Promise<any> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) throw new WorkspaceError("TOO_LARGE", "Request too large.");
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

export function createWebHandler(store: WorkspaceStore, opts: { maxFileBytes: number }) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://local");
    } catch {
      return void res.writeHead(400).end("Bad request");
    }
    const p = url.pathname;
    try {
      if (p === "/healthz") return void res.writeHead(200).end("ok");
      if (p === "/api/workspaces" && req.method === "GET") {
        const list = await store.list();
        const out = [];
        for (const w of list) {
          // A workspace deleted since the list was read is left out.
          try { out.push({ ...w, ...summarise(await store.files(w.id)) }); } catch (e) { if (!(e instanceof WorkspaceError)) throw e; }
        }
        return send(res, 200, { workspaces: out });
      }
      if (p === "/api/workspaces" && req.method === "POST") {
        if (!sameSite(req)) return send(res, 403, { error: "forbidden" });
        const body = await readJson(req);
        return send(res, 200, await store.create(String(body.name ?? ""), String(body.notes ?? "")));
      }
      const m = /^\/api\/w\/([a-z0-9-]{1,48})(\/[a-z]+)?$/.exec(p);
      if (m) {
        const id = m[1], action = m[2] ?? "";
        if (action === "" && req.method === "GET") {
          const r = await store.get(id);
          return send(res, 200, { ...r, files: await store.files(id), log: (await store.log(id)).slice(-200) });
        }
        if (action === "/file" && req.method === "GET") {
          const rel = url.searchParams.get("path") ?? "";
          const abs = await store.resolve(id, rel);
          const h = await fs.open(abs, C.O_RDONLY | C.O_NOFOLLOW).catch(() => null);
          const st = h && (await h.stat().catch(() => null));
          if (!h || !st?.isFile()) {
            await h?.close().catch(() => {});
            return send(res, 404, { error: "not found" });
          }
          const ext = path.extname(abs).toLowerCase();
          const inline = url.searchParams.get("view") === "1" && TYPES[ext] && ext !== ".svg";
          res.writeHead(200, {
            "content-type": inline ? TYPES[ext] : "application/octet-stream",
            "content-length": String(st.size),
            "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(abs))}`,
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          });
          // The file stays open even if the workspace is deleted meanwhile; a read error ends the response.
          return void pipeline(h.createReadStream(), res).catch(() => res.destroy());
        }
        if (action === "/upload" && req.method === "POST") {
          if (!sameSite(req)) return send(res, 403, { error: "forbidden" });
          const name = safeFileName(url.searchParams.get("filename") ?? "upload");
          const added = await store.addFile(id, "sources", name, req, { maxBytes: opts.maxFileBytes, source: { upload: "web", filename: name } });
          return send(res, 200, added);
        }
        if (action === "/remove" && req.method === "POST") {
          if (!sameSite(req)) return send(res, 403, { error: "forbidden" });
          const rel = String((await readJson(req)).path ?? "");
          // Only sources/ is the Workspace app's folder; design/ and slice/ belong to Model and Slice.
          if (!rel.startsWith("sources/")) return send(res, 400, { error: "NOT_ALLOWED", message: "Only files in sources/ can be deleted here." });
          return send(res, 200, await store.removeFile(id, rel));
        }
        if (action === "/rename" && req.method === "POST") {
          if (!sameSite(req)) return send(res, 403, { error: "forbidden" });
          const body = await readJson(req);
          return send(res, 200, await store.rename(id, String(body.name ?? ""), typeof body.notes === "string" ? body.notes : undefined));
        }
      }
      send(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof WorkspaceError) return send(res, e.code === "NOT_FOUND" ? 404 : 400, { error: e.code, message: e.message });
      console.error("[web]", e);
      if (!res.headersSent) send(res, 500, { error: "internal" });
      else res.destroy();
    }
  };
}
