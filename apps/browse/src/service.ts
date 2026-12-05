// The site-independent layer both the MCP tools and the web page use:
// fan-out search, model lookup by site+id or URL, and file fetching.

import { createHash } from "node:crypto";
import { request } from "./http.js";
import { zipExtract } from "./zip.js";
import {
  SITES,
  SiteError,
  type Comment,
  type DownloadLink,
  type ModelSummary,
  type Page,
  type SearchOptions,
  type SiteAdapter,
  type SiteId,
  type SiteStatus,
} from "./types.js";

export interface SiteSearchResult {
  site: SiteId;
  ok: boolean;
  total?: number;
  count: number;
  error?: string;
  errorCode?: string;
}

export interface CombinedSearch {
  query: string;
  results: ModelSummary[];
  sites: SiteSearchResult[];
  /** Pass back as `cursor` to get the next page from every site that has more. */
  next?: string;
}

export class ModelSearch {
  readonly adapters: Map<SiteId, SiteAdapter>;
  /** Told about every page of search results (the matcher uses it). */
  onResults?: (items: ModelSummary[]) => void;

  constructor(adapters: SiteAdapter[]) {
    this.adapters = new Map(adapters.map((a) => [a.id, a]));
  }

  site(id: string): SiteAdapter {
    const a = this.adapters.get(id as SiteId);
    if (!a) throw new Error(`Unknown site "${id}". Use one of: ${SITES.join(", ")}.`);
    return a;
  }

  async search(
    query: string,
    opts: { sites?: SiteId[]; limit: number; sort?: SearchOptions["sort"]; freeOnly?: boolean; cursor?: string },
  ): Promise<CombinedSearch> {
    const cursors: Partial<Record<SiteId, string>> = opts.cursor ? decodeCursor(opts.cursor) : {};
    const wanted = opts.cursor ? (Object.keys(cursors) as SiteId[]) : (opts.sites?.length ? opts.sites : SITES);
    const settled = await Promise.allSettled(
      wanted.map((id) => this.site(id).search(query, { limit: opts.limit, sort: opts.sort, freeOnly: opts.freeOnly, cursor: cursors[id] })),
    );
    const perSite: ModelSummary[][] = [];
    const sites: SiteSearchResult[] = [];
    const nextCursors: Partial<Record<SiteId, string>> = {};
    settled.forEach((r, i) => {
      const site = wanted[i];
      if (r.status === "fulfilled") {
        perSite.push(r.value.items);
        sites.push({ site, ok: true, total: r.value.total, count: r.value.items.length });
        if (r.value.next) nextCursors[site] = r.value.next;
      } else {
        const e = r.reason as Error;
        sites.push({ site, ok: false, count: 0, error: e.message, errorCode: e instanceof SiteError ? e.code : "upstream" });
      }
    });
    // Interleave so the first screen shows the best hit from every site.
    const results: ModelSummary[] = [];
    for (let i = 0; perSite.some((list) => i < list.length); i++) {
      for (const list of perSite) if (i < list.length) results.push(list[i]);
    }
    this.onResults?.(results);
    return { query, results, sites, next: Object.keys(nextCursors).length ? encodeCursor(nextCursors) : undefined };
  }

  /**
   * Comments from several copies of one model (the same model on different
   * sites), newest first, each marked with the copy it is on.
   */
  async commentsAcross(refs: { site: SiteId; id: string }[], opts: { limit: number; cursor?: string }): Promise<Page<Comment> & { sources: { site: SiteId; id: string; ok: boolean; error?: string }[] }> {
    let cursors: Record<string, string> = {};
    if (opts.cursor) {
      try {
        cursors = JSON.parse(Buffer.from(opts.cursor, "base64url").toString("utf8"));
      } catch {
        throw new Error("That cursor is not one this server gave out.");
      }
    }
    const wanted = opts.cursor ? refs.filter((r) => typeof cursors[`${r.site}:${r.id}`] === "string") : refs;
    const per = Math.max(5, Math.ceil(opts.limit / Math.max(1, wanted.length)));
    const settled = await Promise.allSettled(wanted.map((r) => this.site(r.site).comments(r.id, { limit: per, cursor: cursors[`${r.site}:${r.id}`] })));
    const items: Comment[] = [];
    const next: Record<string, string> = {};
    const sources = settled.map((r, i) => {
      const ref = wanted[i];
      if (r.status === "rejected") return { ...ref, ok: false, error: (r.reason as Error).message };
      for (const c of r.value.items) items.push({ ...c, site: ref.site, modelId: ref.id });
      if (r.value.next) next[`${ref.site}:${ref.id}`] = r.value.next;
      return { ...ref, ok: true };
    });
    items.sort((a, b) => (b.created ?? "").localeCompare(a.created ?? ""));
    return { items, sources, next: Object.keys(next).length ? Buffer.from(JSON.stringify(next)).toString("base64url") : undefined };
  }

  async statuses(): Promise<SiteStatus[]> {
    return Promise.all([...this.adapters.values()].map((a) => a.status()));
  }

  /** Open a file for streaming (no size limit here: the reader sets one). */
  /** The last zip downloaded to take files out of, so adding several of its files fetches it once. */
  private zipCache?: { key: string; at: number; bytes: Promise<Buffer> };

  private async fileFromZip(siteId: SiteId, modelId: string, link: DownloadLink, maxOut: number): Promise<Buffer> {
    const key = `${siteId}:${modelId}`;
    if (!this.zipCache || this.zipCache.key !== key || Date.now() - this.zipCache.at > ZIP_CACHE_MS) {
      const bytes = fetchBytes(siteId, link.url, MAX_ZIP_BYTES, link.headers).then((z) => z.bytes);
      bytes.catch(() => { if (this.zipCache?.bytes === bytes) this.zipCache = undefined; });
      this.zipCache = { key, at: Date.now(), bytes };
    }
    const zip = await this.zipCache.bytes;
    try {
      return zipExtract(zip, link.zipEntry!, maxOut);
    } catch (e) {
      throw new SiteError(siteId, (e as Error).message, (e as Error).message.includes("limit") ? "bad_request" : "upstream");
    }
  }

  /** Opens a file for streaming. maxBytes bounds a file taken out of a zip, which is unpacked in memory. */
  async openFile(siteId: SiteId, modelId: string, fileId: string, maxBytes = MAX_ZIP_BYTES) {
    const link = await this.site(siteId).downloadLink(modelId, fileId);
    if (link.zipEntry) {
      const one = await this.fileFromZip(siteId, modelId, link, maxBytes);
      return {
        link,
        size: one.length,
        bytes: (async function* () { yield new Uint8Array(one.buffer, one.byteOffset, one.length); })(),
        cancel: async () => undefined,
      };
    }
    const res: Response = await request(siteId, link.url, { raw: true, headers: { accept: "*/*", ...link.headers }, timeoutMs: 120000 });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new SiteError(siteId, `File download failed (HTTP ${res.status}).`, res.status === 401 || res.status === 403 ? "needs_sign_in" : "upstream");
    }
    const body = res.body;
    async function* chunks() {
      const reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          yield value;
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }
    return {
      link,
      size: Number(res.headers.get("content-length") ?? 0) || undefined,
      bytes: chunks(),
      /** Drops the response without reading it, closing the connection. */
      cancel: () => body.cancel().catch(() => undefined),
    };
  }

  /** Fetch a file's bytes (bounded), for inline return or local saving. */
  async fetchFile(siteId: SiteId, modelId: string, fileId: string, maxBytes: number) {
    const link = await this.site(siteId).downloadLink(modelId, fileId);
    if (link.zipEntry) {
      const one = await this.fileFromZip(siteId, modelId, link, maxBytes);
      return { link, bytes: one, size: one.length, sha256: createHash("sha256").update(one).digest("hex"), contentType: "application/octet-stream" };
    }
    return { link, ...(await fetchBytes(siteId, link.url, maxBytes, link.headers)) };
  }
}

/** The largest zip downloaded to take one file out of it. */
const MAX_ZIP_BYTES = 1024 * 1024 * 1024;
const ZIP_CACHE_MS = 2 * 60 * 1000;

export async function fetchBytes(site: SiteId, url: string, maxBytes: number, headers?: Record<string, string>) {
  const res: Response = await request(site, url, { raw: true, headers: { accept: "*/*", ...headers }, timeoutMs: 120000 });
  if (!res.ok) {
    await res.body?.cancel();
    throw new SiteError(site, `File download failed (HTTP ${res.status}).`, res.status === 401 || res.status === 403 ? "needs_sign_in" : "upstream");
  }
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > maxBytes) {
    await res.body?.cancel();
    throw new SiteError(site, `File is ${declared} bytes, over the ${maxBytes}-byte limit for this call. Use get_download_link instead.`, "bad_request");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = res.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new SiteError(site, `File is over the ${maxBytes}-byte limit for this call. Use get_download_link instead.`, "bad_request");
    }
    chunks.push(Buffer.from(value));
  }
  const bytes = Buffer.concat(chunks);
  return {
    bytes,
    size,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    contentType: res.headers.get("content-type") ?? "application/octet-stream",
  };
}

export function encodeCursor(c: Partial<Record<SiteId, string>>): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

export function decodeCursor(cursor: string): Partial<Record<SiteId, string>> {
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    const out: Partial<Record<SiteId, string>> = {};
    for (const site of SITES) if (typeof v[site] === "string") out[site] = v[site];
    return out;
  } catch {
    throw new Error("That cursor is not one this server gave out.");
  }
}

/** Work out site + model id from a model page URL on any of the three sites. */
export function parseModelUrl(input: string): { site: SiteId; id: string } | undefined {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return undefined;
  }
  const host = u.hostname.replace(/^www\./, "");
  if (host === "printables.com") {
    const m = /\/model\/(\d+)/.exec(u.pathname);
    return m ? { site: "printables", id: m[1] } : undefined;
  }
  if (host === "makerworld.com" || host.endsWith(".makerworld.com")) {
    const m = /\/models\/(\d+)/.exec(u.pathname);
    return m ? { site: "makerworld", id: m[1] } : undefined;
  }
  if (host === "thingiverse.com") {
    const m = /\/thing:(\d+)/.exec(u.pathname);
    return m ? { site: "thingiverse", id: m[1] } : undefined;
  }
  return undefined;
}
