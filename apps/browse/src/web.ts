// The personal web page: search across the three sites, look at a model
// (pictures, videos, files, comments), download files, and sign in to
// MakerWorld and Thingiverse so the service can keep those sessions.
//
// The page has no sign-in of its own. It is meant for a private network, or to
// sit behind a sign-in done by the proxy in front of it. Every POST must still
// carry a custom header and a same-site Origin, so another website open in the
// same browser can't drive it.

import { addToWorkspace } from "./to-workspace.js";
import { WorkspaceError, type WorkspaceStore } from "@studio/workspace-store";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AiError, type ChatGPT } from "./chatgpt.js";
import type { SavedStore } from "./saved.js";
import { fetchBytes, parseModelUrl, type ModelSearch } from "./service.js";
import type { Summarizer } from "./summary.js";
import { keyOf, splitKey, type Matcher } from "./matcher.js";
import type { MakerWorld } from "./sites/makerworld.js";
import type { Thingiverse } from "./sites/thingiverse.js";
import { SITES, SiteError, type SiteId } from "./types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(path.join(here, "..", "public", "index.html"), "utf8");

export interface WebOptions {
  /** Signs the short-lived Thingiverse sign-in state cookie. */
  cookieKey: Buffer;
  /** Public address of the page, e.g. http://zimaos:8191 — used for the Thingiverse callback. */
  publicUrl?: string;
  /** Always mark cookies Secure. Otherwise they are Secure only on requests a proxy says came in over HTTPS. */
  secureCookie: boolean;
  /** ChatGPT sign-in and model summaries, when set up. */
  ai?: { chatgpt: ChatGPT; summarizer: Summarizer };
  /** The Saved list, when the server keeps one. */
  saved?: SavedStore;
  /** Finds the same model on several sites. */
  matcher?: Matcher;
  /** 3D Studio's shared workspaces, for "Add to workspace". */
  workspaces?: WorkspaceStore;
  maxWorkspaceFileBytes?: number;
}

function sign(key: Buffer, value: string) {
  return createHmac("sha256", key).update(value).digest("base64url");
}

function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** The path the site serves this app under (studio.adamcoulter.au/browse), from the platform's X-Forwarded-Prefix. */
function prefix(req: IncomingMessage): string {
  const p = String(req.headers["x-forwarded-prefix"] ?? "");
  return /^\/[A-Za-z0-9_-]+$/.test(p) ? p : "";
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(text);
}

async function readJson(req: IncomingMessage, max = 64 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new Error("Request too large");
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createWebHandler(svc: ModelSearch, mw: MakerWorld, tv: Thingiverse, opts: WebOptions) {
  // Behind Caddy the page is HTTPS; on the LAN it is plain HTTP, where a
  // Secure cookie would be dropped. Follow the scheme the request came in on.
  function secure(req: IncomingMessage) {
    return opts.secureCookie || req.headers["x-forwarded-proto"] === "https";
  }

  function callbackUrl(req: IncomingMessage) {
    const base = opts.publicUrl ?? `${req.headers["x-forwarded-proto"] === "https" ? "https" : "http"}://${req.headers.host}`;
    return `${base.replace(/\/$/, "")}/auth/thingiverse/callback`;
  }

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://local");
    } catch {
      // Node accepts some request targets (such as "//[") that URL rejects.
      res.writeHead(400).end("Bad request");
      return;
    }
    const p = url.pathname;
    const security = {
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    };
    try {
      if (p === "/healthz") return send(res, 200, "ok");

      if (req.method === "GET" && (p === "/" || p === "/index.html")) {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'self'; img-src * data:; media-src *; frame-src https://www.youtube-nocookie.com https://player.vimeo.com; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
          ...security,
        });
        return res.end(PAGE);
      }

      if (req.method === "POST") {
        if (req.headers["x-requested-with"] !== "model-search") return send(res, 403, { error: "Missing request header." });
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { error: "Cross-site request refused." });
      }

      if (p === "/api/status") return send(res, 200, { sites: await svc.statuses(), chatgpt: opts.ai ? await opts.ai.chatgpt.status() : undefined, thingiverseOAuth: Boolean(tv.oauth.clientId && tv.oauth.clientSecret), callbackUrl: callbackUrl(req) });

      if (p === "/api/search") {
        const q = url.searchParams.get("q") ?? "";
        if (!q.trim()) return send(res, 400, { error: "Type something to search for." });
        const sites = (url.searchParams.get("sites") ?? "").split(",").filter((s): s is SiteId => (SITES as string[]).includes(s));
        const r = await svc.search(q, {
          sites,
          limit: Math.min(Number(url.searchParams.get("limit") ?? 12) || 12, 50),
          sort: (url.searchParams.get("sort") as any) || "relevance",
          freeOnly: url.searchParams.get("free") === "1",
          cursor: url.searchParams.get("cursor") ?? undefined,
        });
        return send(res, 200, r);
      }

      const ref = () => {
        const fromUrl = url.searchParams.get("url");
        if (fromUrl) {
          const r = parseModelUrl(fromUrl);
          if (!r) throw new SiteError("printables", "Not a model page URL from the three sites.", "bad_request");
          return r;
        }
        const site = url.searchParams.get("site") ?? "";
        const id = url.searchParams.get("id") ?? "";
        if (!(SITES as string[]).includes(site) || !id) throw new SiteError("printables", "site and id are needed.", "bad_request");
        return { site: site as SiteId, id };
      };

      // Several copies of one model, as "site:id,site:id".
      const refs = () => {
        const list = (url.searchParams.get("keys") ?? "").split(",").filter(Boolean).slice(0, 8).map(splitKey);
        return list.length ? list : [ref()];
      };

      if (p === "/api/model") {
        const r = ref();
        const detail = await svc.site(r.site).details(r.id);
        void opts.matcher?.noteDetail(detail).catch(() => undefined);
        return send(res, 200, { ...detail, group: await opts.matcher?.groupOf(r) });
      }

      // ---- duplicates across sites ----
      if (p === "/api/match" && req.method === "POST") {
        if (!opts.matcher) return send(res, 404, { error: "Matching is not set up on this server." });
        const { keys } = await readJson(req);
        const list = (Array.isArray(keys) ? keys : []).filter((k: unknown): k is string => typeof k === "string").slice(0, 200);
        for (const k of list) splitKey(k);
        // One JSON line per update: the groups known now, then again as more checks finish.
        res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no", ...security });
        let closed = false;
        res.on("close", () => (closed = true));
        await opts.matcher.match(list, (groups) => {
          if (!closed) res.write(`${JSON.stringify({ groups })}\n`);
        }, { budgetMs: 90_000 });
        if (!closed) res.end(`${JSON.stringify({ done: true })}\n`);
        return;
      }
      if (p === "/api/match/merge" && req.method === "POST") {
        if (!opts.matcher) return send(res, 404, { error: "Matching is not set up on this server." });
        const { keys } = await readJson(req);
        const list = (Array.isArray(keys) ? keys : []).map(String).slice(0, 8).map(splitKey);
        return send(res, 200, { group: await opts.matcher.merge(list) });
      }
      if (p === "/api/match/split" && req.method === "POST") {
        if (!opts.matcher) return send(res, 404, { error: "Matching is not set up on this server." });
        const { key } = await readJson(req);
        const r = splitKey(String(key ?? ""));
        return send(res, 200, { key: keyOf(r), rest: (await opts.matcher.split(r)) ?? null });
      }
      if (p === "/api/files") {
        const r = ref();
        return send(res, 200, await svc.site(r.site).files(r.id));
      }
      if (p === "/api/comments" && url.searchParams.get("keys")) {
        return send(res, 200, await svc.commentsAcross(refs(), { limit: 30, cursor: url.searchParams.get("cursor") ?? undefined }));
      }
      if (p === "/api/comments") {
        const r = ref();
        return send(res, 200, await svc.site(r.site).comments(r.id, { limit: 30, cursor: url.searchParams.get("cursor") ?? undefined }));
      }
      if (p === "/api/download") {
        const r = ref();
        const fileId = url.searchParams.get("file") ?? "";
        const link = await svc.site(r.site).downloadLink(r.id, fileId);
        if (!link.headers) {
          res.writeHead(302, { location: link.url, "cache-control": "no-store", ...security });
          return res.end();
        }
        const f = link.zipEntry ? await svc.fetchFile(r.site, r.id, fileId, 512 * 1024 * 1024) : await fetchBytes(r.site, link.url, 512 * 1024 * 1024, link.headers);
        res.writeHead(200, {
          "content-type": f.contentType,
          "content-length": String(f.size),
          "content-disposition": `attachment; filename="${link.name.replace(/["\\\r\n]/g, "_")}"`,
          "cache-control": "no-store",
          ...security,
        });
        return res.end(f.bytes);
      }

      // ---- 3D Studio workspaces ----
      if (p === "/api/workspaces" && req.method === "GET") {
        if (!opts.workspaces) return send(res, 200, { available: false, workspaces: [] });
        const list = await opts.workspaces.list();
        return send(res, 200, { available: true, workspaces: list.map((w) => ({ id: w.id, name: w.name, updated: w.updated })) });
      }
      if (p === "/api/workspace/add" && req.method === "POST") {
        if (!opts.workspaces) return send(res, 404, { error: "Workspaces are not set up on this server." });
        const { site, id, workspace, files } = await readJson(req);
        if (!(SITES as string[]).includes(site) || typeof id !== "string" || !id || typeof workspace !== "string") return send(res, 400, { error: "site, id and workspace are needed." });
        const fileIds = Array.isArray(files) ? files.filter((f: unknown): f is string => typeof f === "string") : undefined;
        try {
          return send(res, 200, await addToWorkspace(svc, opts.workspaces, { site, id, workspace, fileIds }, opts.maxWorkspaceFileBytes ?? 2 * 1024 ** 3));
        } catch (e) {
          if (e instanceof WorkspaceError) return send(res, e.code === "NOT_FOUND" ? 404 : 400, { error: e.message });
          throw e;
        }
      }

      // ---- saved list ----
      if (p === "/api/saved" || p === "/api/saved/remove") {
        if (!opts.saved) return send(res, 404, { error: "The Saved list is not set up on this server." });
        if (req.method === "POST") {
          const { site, id } = await readJson(req);
          if (!(SITES as string[]).includes(site) || typeof id !== "string" || !id) return send(res, 400, { error: "site and id are needed." });
          if (p === "/api/saved/remove") await opts.saved.remove(site, id);
          // Read the model from its site, so the list only ever holds real listings.
          else await opts.saved.add(await svc.site(site).details(id));
        }
        return send(res, 200, { items: await opts.saved.list() });
      }

      // ---- summaries ----
      if (p === "/api/summary" && req.method === "POST") {
        if (!opts.ai) return send(res, 404, { error: "Summaries are not set up on this server." });
        const rs = refs();
        const result = url.searchParams.get("cached") === "1"
          ? await opts.ai.summarizer.cachedGroup(rs)
          : await opts.ai.summarizer.summarizeGroup(rs, { refresh: url.searchParams.get("refresh") === "1" });
        return send(res, 200, result ?? { cached: false, summary: null });
      }

      if (p === "/api/chatgpt/models") {
        if (!opts.ai) return send(res, 404, { error: "Summaries are not set up on this server." });
        if (req.method === "POST") {
          const { model } = await readJson(req);
          const want = String(model ?? "").trim();
          if (want) {
            const { models } = await opts.ai.summarizer.modelChoice();
            if (!models.includes(want)) return send(res, 400, { error: "That model isn't one your sign-in lists." });
          }
          await opts.ai.summarizer.setModel(want || undefined);
        }
        return send(res, 200, await opts.ai.summarizer.modelChoice());
      }

      // ---- sign-ins ----
      if (p === "/api/chatgpt/start" && req.method === "POST") {
        if (!opts.ai) return send(res, 404, { error: "Summaries are not set up on this server." });
        return send(res, 200, { url: await opts.ai.chatgpt.startSignIn() });
      }
      if (p === "/api/chatgpt/finish" && req.method === "POST") {
        if (!opts.ai) return send(res, 404, { error: "Summaries are not set up on this server." });
        const { url: pasted } = await readJson(req);
        const account = await opts.ai.chatgpt.finishSignIn(String(pasted ?? ""));
        return send(res, 200, { ok: true, account });
      }
      if (p === "/api/makerworld/send-code" && req.method === "POST") {
        const { email } = await readJson(req);
        if (!/^[^@\s]+@[^@\s]+$/.test(String(email ?? ""))) return send(res, 400, { error: "Enter your Bambu account email." });
        await mw.sendCode(String(email));
        return send(res, 200, { ok: true, message: "Bambu has emailed you a 6-digit code." });
      }
      if (p === "/api/makerworld/verify" && req.method === "POST") {
        const { email, code } = await readJson(req);
        if (!/^\d{6}$/.test(String(code ?? "").trim())) return send(res, 400, { error: "The code is 6 digits." });
        const account = await mw.verifyCode(String(email), String(code).trim());
        return send(res, 200, { ok: true, account });
      }
      if (p === "/api/thingiverse/token" && req.method === "POST") {
        const { token } = await readJson(req);
        const t = String(token ?? "").trim();
        if (!/^[A-Za-z0-9._-]{16,512}$/.test(t)) return send(res, 400, { error: "That doesn't look like a Thingiverse token." });
        const account = await tv.saveToken(t, "app");
        return send(res, 200, { ok: true, account });
      }
      if (p === "/api/signout" && req.method === "POST") {
        const { site } = await readJson(req);
        if (site === "makerworld") await mw.signOut();
        else if (site === "thingiverse") await tv.signOut();
        else if (site === "chatgpt" && opts.ai) await opts.ai.chatgpt.signOut();
        else return send(res, 400, { error: "Unknown site." });
        return send(res, 200, { ok: true });
      }
      if (p === "/auth/thingiverse/start") {
        const state = randomBytes(16).toString("base64url");
        res.writeHead(302, {
          location: tv.authorizeUrl(callbackUrl(req), state),
          // Lax so the cookie comes back on Thingiverse's top-level redirect.
          "set-cookie": `ms_tv_state=${state}.${sign(opts.cookieKey, `tv:${state}`)}; Path=${prefix(req)}/auth/thingiverse; HttpOnly; SameSite=Lax; Max-Age=600${secure(req) ? "; Secure" : ""}`,
          ...security,
        });
        return res.end();
      }
      if (p === "/auth/thingiverse/callback") {
        const [state, mac] = (cookies(req).ms_tv_state ?? "").split(".");
        const given = url.searchParams.get("state") ?? "";
        const code = url.searchParams.get("code") ?? "";
        let message: string;
        if (!state || !mac || !safeEqual(mac, sign(opts.cookieKey, `tv:${state}`)) || !safeEqual(state, given)) {
          message = "Thingiverse sign-in failed: the reply did not match this page's request. Try again.";
        } else if (!code) {
          message = `Thingiverse sign-in was cancelled${url.searchParams.get("error") ? ` (${url.searchParams.get("error")})` : ""}.`;
        } else {
          try {
            message = `Signed in to Thingiverse as ${await tv.finishOAuth(code)}.`;
          } catch (error) {
            message = `Thingiverse sign-in failed: ${(error as Error).message}`;
          }
        }
        res.writeHead(302, {
          location: `${prefix(req)}/#notice=${encodeURIComponent(message)}`,
          "set-cookie": `ms_tv_state=; Path=${prefix(req)}/auth/thingiverse; Max-Age=0`,
          ...security,
        });
        return res.end();
      }

      return send(res, 404, { error: "Not found" });
    } catch (error) {
      const e = error as Error;
      if (e instanceof AiError) {
        const aiStatus = { not_signed_in: 409, sign_in_failed: 400, usage_limit: 429, upstream: 502 } as const;
        return send(res, aiStatus[e.code], { error: e.message, code: e.code });
      }
      const status = e instanceof SiteError ? ({ needs_sign_in: 401, blocked: 502, not_found: 404, rate_limited: 429, bad_request: 400, upstream: 502 } as const)[e.code] : 500;
      return send(res, status, { error: e.message, code: e instanceof SiteError ? e.code : "error" });
    }
  };
}
