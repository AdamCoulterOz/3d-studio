// One polite HTTP client for every site: an honest User-Agent, a minimum gap
// between requests to the same host, a small concurrency cap, timeouts, and
// a single back-off retry when a site says "slow down" (429/503 + Retry-After).
// It never tries to get past a bot check: a Cloudflare challenge is reported
// as `blocked` so the person can decide what to do.

import https from "node:https";
import { Readable } from "node:stream";
import { SiteError, type SiteId } from "./types.js";

export const USER_AGENT =
  process.env.MODEL_SEARCH_USER_AGENT ?? "model-search-mcp/0.1 (personal, self-hosted; one user)";

interface HostState {
  nextAt: number;
  active: number;
  waiters: Array<() => void>;
}

const hosts = new Map<string, HostState>();
const MIN_GAP_MS = Number(process.env.MODEL_SEARCH_MIN_GAP_MS ?? 350);
const MAX_PER_HOST = Number(process.env.MODEL_SEARCH_MAX_PER_HOST ?? 2);
const TIMEOUT_MS = Number(process.env.MODEL_SEARCH_TIMEOUT_MS ?? 20000);

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquire(host: string): Promise<() => void> {
  let state = hosts.get(host);
  if (!state) {
    state = { nextAt: 0, active: 0, waiters: [] };
    hosts.set(host, state);
  }
  const s = state;
  while (s.active >= MAX_PER_HOST) {
    await new Promise<void>((resolve) => s.waiters.push(resolve));
  }
  s.active++;
  const wait = s.nextAt - Date.now();
  s.nextAt = Math.max(Date.now(), s.nextAt) + MIN_GAP_MS;
  if (wait > 0) await sleep(wait);
  return () => {
    s.active--;
    s.waiters.shift()?.();
  };
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | URLSearchParams;
  json?: unknown;
  /** Return the raw Response instead of parsing JSON (for redirects / binary). */
  raw?: boolean;
  redirect?: RequestRedirect;
  timeoutMs?: number;
}

// Requests go through node:https rather than the built-in fetch. Fetch adds
// browser-style headers (sec-fetch-mode and friends) that make Cloudflare treat
// a plain API call with a valid token as a browser that failed its check;
// node:https sends only the headers we set.
const NO_BODY = new Set([101, 204, 205, 304]);

export function send(
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string | URLSearchParams; redirect: RequestRedirect; signal: AbortSignal },
  hops = 0,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const body = init.body === undefined ? undefined : String(init.body);
    const headers = { ...init.headers };
    if (body !== undefined) {
      headers["content-length"] = String(Buffer.byteLength(body));
      if (init.body instanceof URLSearchParams && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/x-www-form-urlencoded";
      }
    }
    const req = https.request(url, { method: init.method, headers, signal: init.signal }, (res) => {
      const status = res.statusCode ?? 502;
      const location = res.headers.location;
      if (init.redirect === "follow" && status >= 300 && status < 400 && location) {
        res.resume();
        if (hops >= 5) return reject(new Error("too many redirects"));
        const next = new URL(location, url);
        if (next.protocol !== "https:") return reject(new Error(`redirect to non-HTTPS ${next.host}`));
        const toGet = status === 303 || ((status === 301 || status === 302) && init.method === "POST");
        const nextHeaders = { ...init.headers };
        // Never carry credentials to another host.
        if (next.host !== url.host) for (const k of Object.keys(nextHeaders)) if (/^(authorization|cookie)$/i.test(k)) delete nextHeaders[k];
        return resolve(send(next, { ...init, headers: nextHeaders, method: toGet ? "GET" : init.method, body: toGet ? undefined : init.body }, hops + 1));
      }
      const out = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        for (const one of Array.isArray(v) ? v : [v]) out.append(k, one);
      }
      const stream = NO_BODY.has(status) || init.method === "HEAD" ? null : (Readable.toWeb(res) as ReadableStream);
      if (!stream) res.resume();
      resolve(new Response(stream, { status, statusText: res.statusMessage, headers: out }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export function isCloudflareChallenge(res: Response): boolean {
  return res.headers.get("cf-mitigated") === "challenge";
}

export async function request(site: SiteId, url: string, opts: RequestOptions = {}): Promise<any> {
  const target = new URL(url);
  if (target.protocol !== "https:") throw new SiteError(site, `Refusing non-HTTPS request to ${target.host}`, "bad_request");
  const headers: Record<string, string> = {
    "user-agent": USER_AGENT,
    accept: "application/json",
    ...opts.headers,
  };
  let body = opts.body;
  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    headers["content-type"] = "application/json";
  }

  for (let attempt = 0; ; attempt++) {
    const release = await acquire(target.host);
    let res: Response;
    try {
      res = await send(target, {
        method: opts.method ?? (body ? "POST" : "GET"),
        headers,
        body,
        redirect: opts.redirect ?? "follow",
        signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS),
      });
    } catch (error) {
      release();
      throw new SiteError(site, `Could not reach ${target.host}: ${(error as Error).message}`, "upstream");
    }
    release();

    if (isCloudflareChallenge(res)) {
      throw new SiteError(
        site,
        `${target.host} answered with a Cloudflare bot check, so this request was not let through. ` +
          `This service does not try to get around that.`,
        "blocked",
      );
    }
    if ((res.status === 429 || res.status === 503) && attempt === 0) {
      const retryAfter = Number(res.headers.get("retry-after") ?? 2);
      const delay = Math.min(Number.isFinite(retryAfter) ? retryAfter : 2, 15) * 1000;
      await res.body?.cancel();
      await sleep(delay);
      continue;
    }
    if (res.status === 429) throw new SiteError(site, `${target.host} is rate limiting; try again shortly.`, "rate_limited");
    if (opts.raw) return res;

    const text = await res.text();
    let data: any = undefined;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (!res.ok) {
      const message =
        (data && (data.error || data.message || data.detail)) || text.slice(0, 200) || res.statusText;
      const code = res.status === 401 || res.status === 403 ? "needs_sign_in" : res.status === 404 ? "not_found" : "upstream";
      throw new SiteError(site, `${target.host} answered ${res.status}: ${String(message).trim()}`, code);
    }
    // Some endpoints (e.g. Bambu's "send code") answer 200 with an empty body.
    if (data === undefined && !text.trim()) return {};
    if (data === undefined) throw new SiteError(site, `${target.host} sent a reply that is not JSON.`, "upstream");
    return data;
  }
}
