// Thingiverse. Uses the official REST API (api.thingiverse.com), which needs
// a token from a Thingiverse developer app: either the app's own App Token
// pasted into the web page, or a personal token from the app's OAuth sign-in.
// Thingiverse puts Cloudflare's bot check in front of the API; when it answers
// with a challenge this adapter reports "blocked" and does not try to get
// around it.

import { request } from "../http.js";
import { htmlToText, videoLinks } from "../text.js";
import {
  SiteError,
  type Comment,
  type DownloadLink,
  type ModelDetail,
  type ModelFile,
  type ModelSummary,
  type Page,
  type SearchOptions,
  type SiteAdapter,
  type SiteStatus,
} from "../types.js";
import type { Vault } from "../vault.js";

const API = "https://api.thingiverse.com";
const WWW = "https://www.thingiverse.com";

const SORT: Record<string, string> = {
  relevance: "relevant",
  popular: "popular",
  newest: "newest",
  downloads: "popular",
};

function person(c: any) {
  if (!c) return undefined;
  return { name: c.name ?? c.first_name ?? "unknown", url: c.public_url ?? (c.name ? `${WWW}/${c.name}` : undefined), avatar: c.thumbnail };
}

function toSummary(t: any): ModelSummary {
  return {
    site: "thingiverse",
    id: String(t.id),
    url: t.public_url ?? `${WWW}/thing:${t.id}`,
    title: t.name,
    author: person(t.creator),
    thumbnail: t.preview_image ?? t.thumbnail,
    license: t.license ?? undefined,
    published: t.added ?? t.created_at ?? undefined,
    stats: {
      likes: t.like_count,
      downloads: t.download_count,
      makes: t.make_count,
      comments: t.comment_count,
      collections: t.collect_count,
    },
    nsfw: Boolean(t.is_nsfw),
  };
}

function bestImage(img: any): string | undefined {
  const sizes: any[] = img?.sizes ?? [];
  const pick = (type: string, size: string) => sizes.find((s) => s.type === type && s.size === size)?.url;
  return pick("display", "large") ?? pick("preview", "featured") ?? pick("display", "medium") ?? img?.url ?? sizes[0]?.url;
}

export interface ThingiverseOAuth {
  clientId?: string;
  clientSecret?: string;
}

export class Thingiverse implements SiteAdapter {
  readonly id = "thingiverse" as const;
  readonly label = "Thingiverse";
  private lastError?: string;

  constructor(
    private readonly vault: Vault,
    readonly oauth: ThingiverseOAuth = {},
  ) {}

  private async token(): Promise<string> {
    const s = await this.vault.get("thingiverse");
    if (!s) {
      throw new SiteError(
        "thingiverse",
        "Thingiverse needs a token from a Thingiverse developer app. Add it on 3D Studio's Sign-ins screen (Thingiverse → sign in or paste App Token).",
        "needs_sign_in",
      );
    }
    return s.token;
  }

  private async get(path: string) {
    const token = await this.token();
    try {
      const data = await request("thingiverse", `${API}${path}`, { headers: { authorization: `Bearer ${token}` } });
      this.lastError = undefined;
      return data;
    } catch (error) {
      if (error instanceof SiteError) this.lastError = error.message;
      throw error;
    }
  }

  async search(query: string, opts: SearchOptions): Promise<Page<ModelSummary>> {
    const page = Number(opts.cursor ?? 1) || 1;
    const params = new URLSearchParams({ type: "things", page: String(page), per_page: String(opts.limit), sort: SORT[opts.sort ?? "relevance"] });
    const data = await this.get(`/search/${encodeURIComponent(query)}/?${params}`);
    const hits: any[] = Array.isArray(data) ? data : (data.hits ?? []);
    const total = Array.isArray(data) ? undefined : data.total;
    return {
      items: hits.map(toSummary),
      total,
      next: hits.length === opts.limit && (!total || page * opts.limit < total) ? String(page + 1) : undefined,
    };
  }

  async details(id: string): Promise<ModelDetail> {
    const [t, images] = await Promise.all([this.get(`/things/${encodeURIComponent(id)}`), this.get(`/things/${encodeURIComponent(id)}/images`)]);
    const html = [t.description_html ?? t.description ?? "", t.instructions_html ?? t.instructions ?? ""].join("\n");
    const description = [htmlToText(t.description_html ?? t.description ?? ""), t.instructions ? `## Print instructions\n${htmlToText(t.instructions_html ?? t.instructions)}` : ""]
      .filter(Boolean)
      .join("\n\n");
    return {
      ...toSummary(t),
      description,
      tags: (t.tags ?? []).map((x: any) => x.name ?? x.tag ?? String(x)),
      category: (t.categories ?? []).map((c: any) => c.name).join(", ") || undefined,
      images: (images ?? []).map((i: any) => ({ url: bestImage(i)!, kind: "image" as const, caption: i.name })).filter((i: any) => i.url),
      videos: videoLinks(html).map((url) => ({ url, kind: "video" as const, embed: true })),
      remixOf: (t.ancestors ?? []).map((a: any) => ({ title: a.name, url: a.public_url ?? `${WWW}/thing:${a.id}` })),
      printSettings: t.details_parts?.length ? { details: t.details_parts } : undefined,
      extra: { wip: t.is_wip || undefined, customizer: t.is_customizer || undefined },
    };
  }

  async files(id: string): Promise<ModelFile[]> {
    const files: any[] = await this.get(`/things/${encodeURIComponent(id)}/files`);
    const out: ModelFile[] = (files ?? []).map((f) => ({
      id: `file:${f.id}`,
      name: f.name,
      kind: /\.(gcode|bgcode)$/i.test(f.name) ? ("gcode" as const) : /\.(stl|3mf|obj|step|stp|scad|f3d|amf)$/i.test(f.name) ? ("model" as const) : ("other" as const),
      format: /\.([a-z0-9]+)$/i.exec(f.name ?? "")?.[1]?.toLowerCase(),
      size: f.size ?? undefined,
      note: f.formatted_size ?? undefined,
    }));
    out.push({ id: "package", name: `thing-${id}.zip`, kind: "pack", format: "zip", note: "Every file of the thing as one zip" });
    return out;
  }

  async downloadLink(modelId: string, fileId: string): Promise<DownloadLink> {
    const token = await this.token();
    if (fileId === "package") {
      const r = await this.get(`/things/${encodeURIComponent(modelId)}/package-url`);
      if (!r.public_url) throw new SiteError("thingiverse", "Thingiverse did not give a zip link for this thing.", "upstream");
      return { url: r.public_url, name: `thing-${modelId}.zip` };
    }
    const fid = fileId.replace(/^file:/, "");
    const meta = await this.get(`/files/${encodeURIComponent(fid)}`);
    // The download endpoint answers with a redirect to a signed file URL.
    const res: Response = await request("thingiverse", `${API}/files/${encodeURIComponent(fid)}/download`, {
      headers: { authorization: `Bearer ${token}` },
      raw: true,
      redirect: "manual",
    });
    const location = res.headers.get("location");
    await res.body?.cancel();
    if (location) return { url: new URL(location, API).toString(), name: meta.name ?? `file-${fid}` };
    if (meta.direct_url || meta.download_url) {
      return { url: meta.direct_url ?? meta.download_url, name: meta.name, headers: meta.direct_url ? undefined : { authorization: `Bearer ${token}` } };
    }
    throw new SiteError("thingiverse", `Thingiverse gave no download link (HTTP ${res.status}).`, "upstream");
  }

  async comments(id: string, opts: { limit: number; cursor?: string }): Promise<Page<Comment>> {
    const page = Number(opts.cursor ?? 1) || 1;
    const data = await this.get(`/things/${encodeURIComponent(id)}/comments?page=${page}&per_page=${opts.limit}`);
    const list: any[] = Array.isArray(data) ? data : (data.comments ?? data.hits ?? []);
    const items: Comment[] = list.map((c) => ({
      id: String(c.id),
      author: person(c.user),
      text: htmlToText(c.body_html ?? c.body ?? ""),
      created: c.added ?? c.created_at,
      likes: c.like_count ?? undefined,
      replyCount: c.reply_count ?? undefined,
    }));
    return { items, next: list.length === opts.limit ? String(page + 1) : undefined };
  }

  async status(): Promise<SiteStatus> {
    const s = await this.vault.get("thingiverse");
    return {
      site: "thingiverse",
      signedIn: Boolean(s),
      account: s?.account,
      note: s
        ? "Token saved. Thingiverse may still answer with a Cloudflare bot check; that shows up as 'blocked'."
        : "Needs a Thingiverse developer app token. Add one on the web page.",
      lastError: this.lastError,
    };
  }

  // ---- sign-in (used by the web page only) ----

  authorizeUrl(redirectUri: string, state: string): string {
    if (!this.oauth.clientId) throw new Error("Thingiverse client id is not configured");
    const p = new URLSearchParams({ client_id: this.oauth.clientId, redirect_uri: redirectUri, response_type: "code", state });
    return `${WWW}/login/oauth/authorize?${p}`;
  }

  async finishOAuth(code: string): Promise<string> {
    if (!this.oauth.clientId || !this.oauth.clientSecret) throw new Error("Thingiverse OAuth is not configured");
    const res: Response = await request("thingiverse", `${WWW}/login/oauth/access_token`, {
      method: "POST",
      body: new URLSearchParams({ client_id: this.oauth.clientId, client_secret: this.oauth.clientSecret, code }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      raw: true,
    });
    const text = await res.text();
    if (!res.ok) throw new SiteError("thingiverse", `Thingiverse sign-in failed (HTTP ${res.status}).`, "needs_sign_in");
    let token = new URLSearchParams(text).get("access_token");
    if (!token) {
      try {
        token = JSON.parse(text).access_token;
      } catch {
        token = null;
      }
    }
    if (!token) throw new SiteError("thingiverse", "Thingiverse sign-in returned no token.", "needs_sign_in");
    return this.saveToken(token, "oauth");
  }

  /** Save a token (pasted App Token or OAuth token) after checking it works. */
  async saveToken(token: string, how: "app" | "oauth"): Promise<string> {
    let account = how === "app" ? "App Token" : "Thingiverse account";
    try {
      const me = await request("thingiverse", `${API}/users/me`, { headers: { authorization: `Bearer ${token}` } });
      if (me?.name) account = me.name;
    } catch (error) {
      // An app token has no "me"; a 401 means the token is wrong. A Cloudflare
      // block is saved anyway so the person can see the real status later.
      if (error instanceof SiteError && error.code === "needs_sign_in" && how === "oauth") throw error;
      if (error instanceof SiteError) this.lastError = error.message;
    }
    await this.vault.set("thingiverse", { token, account, savedAt: Date.now(), extra: { how } });
    return account;
  }

  async signOut(): Promise<void> {
    await this.vault.set("thingiverse", undefined);
  }
}
