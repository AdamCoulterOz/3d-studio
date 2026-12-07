// MakerWorld (Bambu Lab). Uses api.bambulab.com, the backend makerworld.com
// itself calls. Search, details, print profiles and comments are public.
// Downloads need a Bambu account: the person signs in on this service's web
// page with Bambu's emailed 6-digit code (no password is asked for or kept),
// and the resulting access/refresh tokens are kept in the private sign-in file.

import { request } from "../http.js";
import { htmlToText, previewUrl, videoLinks } from "../text.js";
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
import type { SiteSession, Vault } from "../vault.js";

const API = "https://api.bambulab.com";
const SITE = "https://makerworld.com";

function modelUrl(id: string | number, slug?: string) {
  return `${SITE}/en/models/${id}${slug ? `-${slug}` : ""}`;
}

function person(c: any) {
  if (!c) return undefined;
  return {
    name: c.name ?? c.handle ?? "unknown",
    url: c.handle ? `${SITE}/en/@${c.handle}` : undefined,
    avatar: c.avatar || undefined,
  };
}

function toSummary(h: any): ModelSummary {
  return {
    site: "makerworld",
    id: String(h.id),
    url: modelUrl(h.id, h.slug),
    title: h.title,
    author: person(h.designCreator),
    thumbnail: h.cover || h.coverUrl || undefined,
    license: h.license || undefined,
    published: h.createTime || undefined,
    stats: {
      likes: h.likeCount,
      downloads: h.downloadCount,
      makes: h.printCount,
      comments: h.commentCount,
      collections: h.collectionCount,
    },
    // "Exclusive" is a licence, not a price; only points redemption or a paid setting costs anything.
    paid: Boolean(h.is_point_redeemable || h.isPointRedeemable || h.paidSetting?.isPaid),
    nsfw: Boolean(h.nsfw),
  };
}

export interface MakerWorldLogin {
  sendCode(email: string): Promise<void>;
  verifyCode(email: string, code: string): Promise<string>;
  signOut(): Promise<void>;
}

/** A profile's plates: number, name, picture and the objects on it. */
function platesOf(instance: any): { index: number; name?: string; picture?: string; objects?: string[] }[] {
  const plates: any[] = instance?.extention?.modelInfo?.plates ?? [];
  return plates.map((p, i) => ({
    index: Number(p?.index ?? i + 1),
    name: p?.name || undefined,
    picture: [p?.thumbnail?.url, p?.top_picture?.url].find((u) => typeof u === "string" && /^https:/.test(u)),
    objects: Array.isArray(p?.objects) && p.objects.length ? p.objects.map((o: any) => String(o?.name ?? o)).filter(Boolean).slice(0, 30) : undefined,
  }));
}

/** "X2D, 0.4 mm nozzle" from a MakerWorld compatibility entry. */
function printerOf(c: any): string | undefined {
  if (!c?.devProductName) return undefined;
  return c.nozzleDiameter ? `${c.devProductName}, ${c.nozzleDiameter} mm nozzle` : String(c.devProductName);
}

export class MakerWorld implements SiteAdapter, MakerWorldLogin {
  readonly id = "makerworld" as const;
  readonly label = "MakerWorld";
  private lastError?: string;

  constructor(private readonly vault: Vault) {}

  private async session(required: boolean): Promise<SiteSession | undefined> {
    let s = await this.vault.get("makerworld");
    if (s?.expiresAt && s.expiresAt - Date.now() < 24 * 3600 * 1000 && s.refreshToken) {
      s = await this.refresh(s).catch((error) => {
        this.lastError = (error as Error).message;
        return s;
      });
    }
    if (!s && required) {
      throw new SiteError(
        "makerworld",
        "MakerWorld only serves files to a signed-in Bambu account. Sign in on 3D Studio's Sign-ins screen (MakerWorld → email code).",
        "needs_sign_in",
      );
    }
    return s;
  }

  private async refresh(s: SiteSession): Promise<SiteSession> {
    const r = await request("makerworld", `${API}/v1/user-service/user/refreshtoken`, { json: { refreshToken: s.refreshToken } });
    if (!r.accessToken) throw new Error("Bambu did not return a new token");
    const next: SiteSession = {
      ...s,
      token: r.accessToken,
      refreshToken: r.refreshToken || s.refreshToken,
      expiresAt: r.expiresIn ? Date.now() + Number(r.expiresIn) * 1000 : s.expiresAt,
      savedAt: Date.now(),
    };
    await this.vault.set("makerworld", next);
    return next;
  }

  private async get(path: string, auth = false, referer = `${SITE}/`) {
    const s = await this.session(auth);
    const headers: Record<string, string> = { referer };
    if (s) headers.authorization = `Bearer ${s.token}`;
    try {
      return await request("makerworld", `${API}${path}`, { headers });
    } catch (error) {
      if (error instanceof SiteError && error.code === "needs_sign_in" && s) {
        this.lastError = "Bambu rejected the saved sign-in; sign in again on the web page.";
        throw new SiteError("makerworld", this.lastError, "needs_sign_in");
      }
      throw error;
    }
  }

  async search(query: string, opts: SearchOptions): Promise<Page<ModelSummary>> {
    const offset = Number(opts.cursor ?? 0) || 0;
    const params = new URLSearchParams({ keyword: query, limit: String(opts.limit), offset: String(offset) });
    const data = await this.get(`/v1/search-service/select/design2?${params}`);
    let items: ModelSummary[] = (data.hits ?? []).map(toSummary);
    if (opts.freeOnly) items = items.filter((i) => !i.paid);
    const total = data.total ?? undefined;
    const nextOffset = offset + (data.hits?.length ?? 0);
    return { items, total, next: (data.hits?.length ?? 0) === opts.limit && (!total || nextOffset < total) ? String(nextOffset) : undefined };
  }

  async details(id: string): Promise<ModelDetail> {
    const d = await this.get(`/v1/design-service/design/${encodeURIComponent(id)}`);
    const ext = d.designExtension ?? {};
    const pics = [...(ext.design_pictures ?? []), ...(ext.real_pictures ?? [])];
    const videos = [
      ...(ext.design_video ?? []).map((v: any) => v.url ?? v.videoUrl ?? v.link).filter(Boolean),
      ...videoLinks(d.summary ?? ""),
    ];
    return {
      ...toSummary(d),
      description: htmlToText(d.summary ?? ""),
      tags: d.tags ?? [],
      category: (d.categories ?? []).map((c: any) => c.name).join(" / ") || undefined,
      images: pics.map((p: any) => ({
        url: p.url,
        preview: previewUrl(p.url, 800),
        kind: "image" as const,
        caption: p.isRealLifePhoto ? "real-life photo" : p.name || undefined,
      })),
      videos: [...new Set<string>(videos)].map((url) => ({ url, kind: "video" as const, embed: !/\.(mp4|webm|mov)(\?|$)/i.test(url) })),
      remixOf: (d.originals ?? []).map((o: any) => ({ title: o.title, url: modelUrl(o.id ?? o.designId, o.slug) })),
      printSettings: d.defaultInstanceId ? { defaultProfileInstance: d.defaultInstanceId } : undefined,
      extra: {
        modelId: d.modelId,
        staffPick: d.isStaffPicked || undefined,
        printProfiles: (d.instances ?? []).length,
        bom: (ext.design_bom ?? []).length ? ext.design_bom : undefined,
        guides: (ext.design_guide ?? []).length ? ext.design_guide : undefined,
      },
    };
  }

  async files(id: string): Promise<ModelFile[]> {
    const [design, inst] = await Promise.all([
      this.get(`/v1/design-service/design/${encodeURIComponent(id)}`),
      this.get(`/v1/design-service/design/${encodeURIComponent(id)}/instances`),
    ]);
    const signedIn = Boolean(await this.vault.get("makerworld"));
    const files: ModelFile[] = [];
    for (const i of inst.hits ?? []) {
      if (!i.profileId) continue;
      const full = (design.instances ?? []).find((x: any) => x.id === i.id) ?? {};
      files.push({
        id: `profile:${i.id}`,
        name: `${i.title || `profile-${i.profileId}`}.3mf`,
        kind: "profile",
        format: "3mf",
        note: "Print profile (a Bambu Studio / Orca project with settings and plates)",
        needsSignIn: !signedIn,
        details: {
          printTime: full.prediction ? `${Math.floor(full.prediction / 3600)}h ${Math.round((full.prediction % 3600) / 60)}m` : undefined,
          weightGrams: full.weight ?? undefined,
          plates: platesOf(full).length || undefined,
          plateList: platesOf(full).length ? platesOf(full) : undefined,
          printer: printerOf(full.extention?.modelInfo?.compatibility),
          alsoFits: [...new Set(((full.extention?.modelInfo?.otherCompatibility ?? []) as any[]).map((c) => c?.devProductName).filter((n): n is string => typeof n === "string" && n !== ""))],
          profileNote: String(full.summary ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 600) || undefined,
          photos: ((full.pictures ?? []) as any[]).map((p) => p?.url).filter((u): u is string => typeof u === "string" && /^https:/.test(u)),
          needsAms: full.needAms ?? undefined,
          filaments: (full.instanceFilaments ?? []).map((f: any) => `${f.type ?? ""} ${f.color ?? ""}`.trim()),
          downloads: full.downloadCount ?? undefined,
          rating: typeof full.score === "number" && full.score > 0 ? `${Math.round(full.score * 100)}%` : undefined,
          default: full.isDefault ?? undefined,
        },
      });
    }
    const raw: any[] = design.designExtension?.model_files ?? [];
    for (const m of raw) {
      // A protected file is one the designer only shares inside print profiles: MakerWorld
      // leaves it out of the download (an empty zip when every file is protected).
      files.push({
        id: `raw:${encodeURIComponent(m.modelName ?? "")}`,
        name: m.modelName,
        kind: "model",
        format: m.modelType || /\.([a-z0-9]+)$/i.exec(m.modelName ?? "")?.[1],
        size: m.modelSize || undefined,
        note: m.protected ? "Raw model file the designer keeps inside the print profiles; it can't be downloaded on its own." : "Raw model file (comes out of MakerWorld's zip of all the model files).",
        needsSignIn: true,
        ...(m.protected ? { unavailable: "The designer only shares this file inside the print profiles." } : {}),
      });
    }
    if (raw.some((m) => !m.protected)) {
      files.push({
        id: "raw:all",
        name: `${design.slug || design.id}-models.zip`,
        kind: "pack",
        format: "zip",
        note: "All raw model files as one zip.",
        needsSignIn: true,
      });
    }
    return files;
  }

  async downloadLink(modelId: string, fileId: string): Promise<DownloadLink> {
    if (fileId.startsWith("profile:")) {
      // profile:<instanceId>. Older ids were profile:<profileId>:<modelId>; those are refused below.
      const parts = fileId.split(":");
      if (parts.length !== 2 || !/^\d+$/.test(parts[1])) {
        throw new SiteError("makerworld", "That MakerWorld file id is out of date; call list_model_files again.", "bad_request");
      }
      const r = await this.get(`/v1/design-service/instance/${parts[1]}/f3mf?type=download`, true);
      if (!r.url) throw new SiteError("makerworld", "MakerWorld returned no download URL for that profile.", "upstream");
      const name = String(r.name || `profile-${parts[1]}.3mf`);
      return { url: r.url, name: /\.3mf$/i.test(name) ? name : `${name}.3mf`, expiresIn: 300 };
    }
    if (fileId.startsWith("raw:")) {
      // MakerWorld gives the raw model files only as one zip of them all, and only to a
      // signed-in request that comes from the model's own page (Referer), as its download button does.
      if (!/^\d+$/.test(modelId)) throw new SiteError("makerworld", "That is not a MakerWorld model id.", "bad_request");
      const wanted = fileId === "raw:all" ? undefined : decodeURIComponent(fileId.slice(4));
      const design = await this.get(`/v1/design-service/design/${modelId}`);
      const raw: any[] = design.designExtension?.model_files ?? [];
      const listed = wanted === undefined ? undefined : raw.find((m) => m.modelName === wanted);
      if (wanted !== undefined && !listed) throw new SiteError("makerworld", `No raw file ${wanted} on this model; call list_model_files again.`, "bad_request");
      if (listed?.protected || (wanted === undefined && !raw.some((m) => !m.protected))) {
        throw new SiteError(
          "makerworld",
          "The designer doesn't let MakerWorld hand out this model's raw files. Use a print profile (3MF), which contains the model.",
          "blocked",
        );
      }
      const page = `${SITE}/en/models/${modelId}`;
      const r = await this.get(`/v1/design-service/design/${modelId}/model?modelType=all&type=download`, true, page);
      if (!r.url) throw new SiteError("makerworld", "MakerWorld returned no download URL for the model files.", "upstream");
      const zip = { url: String(r.url), name: String(r.name || `${modelId}-models.zip`), expiresIn: 300, headers: { referer: page } };
      if (fileId === "raw:all") return /\.zip$/i.test(zip.name) ? zip : { ...zip, name: `${zip.name}.zip` };
      return { ...zip, name: wanted!.split("/").pop()!, zipEntry: wanted! };
    }
    throw new SiteError("makerworld", `Unknown MakerWorld file id ${fileId}; use one from list_files.`, "bad_request");
  }

  async comments(id: string, opts: { limit: number; cursor?: string }): Promise<Page<Comment>> {
    const offset = Number(opts.cursor ?? 0) || 0;
    const params = new URLSearchParams({ designId: id, offset: String(offset), limit: String(opts.limit), type: "0", sort: "0" });
    const data = await this.get(`/v1/comment-service/commentandrating?${params}`);
    const items: Comment[] = (data.hits ?? []).map((h: any) => {
      const c = h.comment ?? {};
      const r = h.ratingItem ?? {};
      return {
        id: String(c.id ?? r.id ?? ""),
        author: person(c.user ?? r.user ?? r.creator),
        text: c.content ?? r.content ?? "",
        created: c.createTime ?? r.createTime,
        likes: c.likeCount ?? r.likeCount,
        rating: r.score ?? undefined,
        images: (c.images ?? r.images ?? []).map((i: any) => (typeof i === "string" ? i : i.url)).filter(Boolean),
        replyCount: c.replyCount ?? 0,
        replies: (c.replies ?? []).map((x: any) => ({ id: String(x.id), author: person(x.user), text: x.content ?? "", created: x.createTime })),
      };
    });
    const total = data.total ?? undefined;
    const next = offset + (data.hits?.length ?? 0);
    return { items, total, next: (data.hits?.length ?? 0) === opts.limit && (!total || next < total) ? String(next) : undefined };
  }

  async status(): Promise<SiteStatus> {
    const s = await this.vault.get("makerworld");
    return {
      site: "makerworld",
      signedIn: Boolean(s),
      account: s?.account,
      note: s
        ? "Signed in: search, details, comments and downloads all work."
        : "Search, details and comments work. Sign in (email code) to download print profiles and model files.",
      lastError: this.lastError,
    };
  }

  // ---- sign-in (used by the web page only) ----

  async sendCode(email: string): Promise<void> {
    await request("makerworld", `${API}/v1/user-service/user/sendemail/code`, {
      json: { email, type: "codeLogin" },
      headers: { referer: `${SITE}/` },
    });
  }

  async verifyCode(email: string, code: string): Promise<string> {
    const r = await request("makerworld", `${API}/v1/user-service/user/login`, {
      json: { account: email, code },
      headers: { referer: `${SITE}/` },
    });
    if (!r.accessToken) {
      throw new SiteError("makerworld", `Bambu needs another sign-in step (${r.loginType ?? "unknown"}) that this page can't do yet.`, "needs_sign_in");
    }
    let account = email;
    try {
      const me = await request("makerworld", `${API}/v1/design-user-service/my/preference`, {
        headers: { authorization: `Bearer ${r.accessToken}` },
      });
      account = me?.name || me?.handle || email;
    } catch {
      // The account name is only for display; the email is fine.
    }
    await this.vault.set("makerworld", {
      token: r.accessToken,
      refreshToken: r.refreshToken || undefined,
      expiresAt: r.expiresIn ? Date.now() + Number(r.expiresIn) * 1000 : undefined,
      account,
      savedAt: Date.now(),
    });
    this.lastError = undefined;
    return account;
  }

  async signOut(): Promise<void> {
    await this.vault.set("makerworld", undefined);
  }
}
