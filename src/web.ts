// The personal web page: search across the three sites, look at a model
// (pictures, videos, files, comments), download files, and sign in to
// MakerWorld and Thingiverse so the service can keep those sessions.
//
// The page is for one person. It is locked by a passphrase from a private
// file and a signed, HttpOnly, SameSite=Strict cookie. Every POST must also
// carry a custom header, which a cross-site form can't add.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchBytes, parseModelUrl, type ModelSearch } from "./service.js";
import type { MakerWorld } from "./sites/makerworld.js";
import type { Thingiverse } from "./sites/thingiverse.js";
import { SITES, SiteError, type SiteId } from "./types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(path.join(here, "..", "public", "index.html"), "utf8");
const COOKIE = "ms_session";
const SESSION_DAYS = 30;

export interface WebOptions {
  passphrase?: string;
  cookieKey: Buffer;
  /** Public address of the page, e.g. http://zimaos:8191 — used for the Thingiverse callback. */
  publicUrl?: string;
  /** Always mark cookies Secure. Otherwise they are Secure only on requests a proxy says came in over HTTPS. */
  secureCookie: boolean;
  /**
   * Trust the sign-in done by the HomeLab platform in front of this app: a
   * request carrying X-Auth-User is signed in. Only safe when the platform is
   * the only way in, because it strips any copy a caller sends.
   */
  platformAuth?: boolean;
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
  const failures = new Map<string, { count: number; until: number }>();

  // Behind Caddy the page is HTTPS; on the LAN it is plain HTTP, where a
  // Secure cookie would be dropped. Follow the scheme the request came in on.
  function secure(req: IncomingMessage) {
    return opts.secureCookie || req.headers["x-forwarded-proto"] === "https";
  }

  function sessionCookie(req: IncomingMessage): string {
    const expires = Date.now() + SESSION_DAYS * 86400_000;
    const value = `${expires}.${sign(opts.cookieKey, `ui:${expires}`)}`;
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${secure(req) ? "; Secure" : ""}`;
  }

  function signedIn(req: IncomingMessage): boolean {
    if (opts.platformAuth) return typeof req.headers["x-auth-user"] === "string" && req.headers["x-auth-user"] !== "";
    if (!opts.passphrase) return true; // only allowed when bound to loopback (checked at startup)
    const raw = cookies(req)[COOKIE];
    if (!raw) return false;
    const [expires, mac] = raw.split(".");
    if (!expires || !mac || Number(expires) < Date.now()) return false;
    return safeEqual(mac, sign(opts.cookieKey, `ui:${expires}`));
  }

  function callbackUrl(req: IncomingMessage) {
    const base = opts.publicUrl ?? `${req.headers["x-forwarded-proto"] === "https" ? "https" : "http"}://${req.headers.host}`;
    return `${base.replace(/\/$/, "")}/auth/thingiverse/callback`;
  }

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://local");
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

      if (p === "/api/login" && req.method === "POST") {
        const who = req.socket.remoteAddress ?? "?";
        const f = failures.get(who);
        if (f && f.until > Date.now()) return send(res, 429, { error: "Too many tries. Wait a minute." });
        const body = await readJson(req);
        if (!opts.passphrase || safeEqual(String(body.passphrase ?? ""), opts.passphrase)) {
          failures.delete(who);
          return send(res, 200, { ok: true }, { "set-cookie": sessionCookie(req) });
        }
        const count = (f?.count ?? 0) + 1;
        failures.set(who, { count, until: count >= 5 ? Date.now() + 60_000 : 0 });
        return send(res, 401, { error: "Wrong passphrase." });
      }

      if (!signedIn(req)) {
        if (p.startsWith("/auth/")) {
          res.writeHead(302, { location: "/" });
          return res.end();
        }
        return send(res, 401, { error: "locked" });
      }

      if (p === "/api/logout" && req.method === "POST") {
        return send(res, 200, { ok: true }, { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0` });
      }

      if (p === "/api/status") return send(res, 200, { sites: await svc.statuses(), thingiverseOAuth: Boolean(tv.oauth.clientId && tv.oauth.clientSecret), callbackUrl: callbackUrl(req) });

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

      if (p === "/api/model") {
        const r = ref();
        return send(res, 200, await svc.site(r.site).details(r.id));
      }
      if (p === "/api/files") {
        const r = ref();
        return send(res, 200, await svc.site(r.site).files(r.id));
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
        const f = await fetchBytes(r.site, link.url, 512 * 1024 * 1024, link.headers);
        res.writeHead(200, {
          "content-type": f.contentType,
          "content-length": String(f.size),
          "content-disposition": `attachment; filename="${link.name.replace(/["\\\r\n]/g, "_")}"`,
          "cache-control": "no-store",
          ...security,
        });
        return res.end(f.bytes);
      }

      // ---- sign-ins ----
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
        else return send(res, 400, { error: "Unknown site." });
        return send(res, 200, { ok: true });
      }
      if (p === "/auth/thingiverse/start") {
        const state = randomBytes(16).toString("base64url");
        res.writeHead(302, {
          location: tv.authorizeUrl(callbackUrl(req), state),
          // Lax so the cookie comes back on Thingiverse's top-level redirect.
          "set-cookie": `ms_tv_state=${state}.${sign(opts.cookieKey, `tv:${state}`)}; Path=/auth/thingiverse; HttpOnly; SameSite=Lax; Max-Age=600${secure(req) ? "; Secure" : ""}`,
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
          location: `/#notice=${encodeURIComponent(message)}`,
          "set-cookie": "ms_tv_state=; Path=/auth/thingiverse; Max-Age=0",
          ...security,
        });
        return res.end();
      }

      return send(res, 404, { error: "Not found" });
    } catch (error) {
      const e = error as Error;
      const status = e instanceof SiteError ? ({ needs_sign_in: 401, blocked: 502, not_found: 404, rate_limited: 429, bad_request: 400, upstream: 502 } as const)[e.code] : 500;
      return send(res, status, { error: e.message, code: e instanceof SiteError ? e.code : "error" });
    }
  };
}
