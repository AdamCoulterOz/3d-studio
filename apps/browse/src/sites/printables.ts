// Printables (Prusa). Everything this service needs (search, details, files,
// download links and comments) is served to anonymous visitors by the same
// GraphQL endpoint the printables.com web app uses, so no sign-in is stored.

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

const API = "https://api.printables.com/graphql/";
const MEDIA = "https://media.printables.com/";
const SITE = "https://www.printables.com";

const SUMMARY_FIELDS = `
  id name slug datePublished likesCount downloadCount makesCount premium price nsfw
  user { id handle publicUsername avatarFilePath }
  image { filePath }
  license { abbreviation name }
`;

const SORT: Record<string, string> = {
  relevance: "best_match",
  popular: "popular",
  newest: "latest",
  downloads: "popular",
};

const FILE_GROUPS: Array<[string, string, ModelFile["kind"]]> = [
  ["stls", "stl", "model"],
  ["gcodes", "gcode", "gcode"],
  ["slas", "sla", "gcode"],
  ["otherFiles", "other", "other"],
  ["downloadPacks", "pack", "pack"],
];

function media(path?: string | null): string | undefined {
  return path ? MEDIA + path.replace(/^\/+/, "") : undefined;
}

function modelUrl(id: string, slug?: string) {
  return `${SITE}/model/${id}${slug ? `-${slug}` : ""}`;
}

function person(user: any) {
  if (!user) return undefined;
  return {
    name: user.publicUsername ?? user.handle ?? "unknown",
    url: user.handle ? `${SITE}/@${user.handle}` : undefined,
    avatar: media(user.avatarFilePath),
  };
}

function toSummary(p: any): ModelSummary {
  return {
    site: "printables",
    id: String(p.id),
    url: modelUrl(String(p.id), p.slug),
    title: p.name,
    author: person(p.user),
    thumbnail: media(p.image?.filePath ?? p.images?.[0]?.filePath),
    license: p.license?.abbreviation ?? p.license?.name,
    published: p.datePublished ?? undefined,
    stats: {
      likes: p.likesCount ?? undefined,
      downloads: p.downloadCount ?? undefined,
      makes: p.makesCount ?? undefined,
      comments: p.commentCount ?? undefined,
    },
    paid: Boolean(p.premium || (p.price && Number(p.price) > 0)),
    nsfw: Boolean(p.nsfw),
  };
}

async function gql(query: string, variables: Record<string, unknown>) {
  const res = await request("printables", API, { json: { query, variables } });
  if (res.errors?.length) {
    throw new SiteError("printables", `Printables: ${res.errors[0].message}`, "upstream");
  }
  return res.data;
}

function offsetCursor(cursor?: string) {
  const n = Number(cursor ?? 0);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export class Printables implements SiteAdapter {
  readonly id = "printables" as const;
  readonly label = "Printables";

  async search(query: string, opts: SearchOptions): Promise<Page<ModelSummary>> {
    const offset = offsetCursor(opts.cursor);
    const data = await gql(
      `query Search($q: String!, $limit: Int, $offset: Int, $ordering: SearchChoicesEnum, $paid: PaidEnum) {
        result: searchPrints2(query: $q, printType: print, limit: $limit, offset: $offset, ordering: $ordering, paid: $paid) {
          totalCount items { ${SUMMARY_FIELDS} }
        }
      }`,
      { q: query, limit: opts.limit, offset, ordering: SORT[opts.sort ?? "relevance"], paid: opts.freeOnly ? "free" : null },
    );
    const items = (data.result?.items ?? []).map(toSummary);
    const total = data.result?.totalCount ?? undefined;
    const nextOffset = offset + items.length;
    return { items, total, next: items.length === opts.limit && (!total || nextOffset < total) ? String(nextOffset) : undefined };
  }

  async details(id: string): Promise<ModelDetail> {
    const data = await gql(
      `query Model($id: ID!) {
        print(id: $id) {
          ${SUMMARY_FIELDS}
          summary description authorship commentCount printDuration weight mmu
          category { name path { name } }
          tags { name }
          images { filePath }
          remixParents { parentPrintId parentPrintName url }
          pdfFilePath
        }
      }`,
      { id },
    );
    const p = data.print;
    if (!p) throw new SiteError("printables", `Printables has no model ${id}.`, "not_found");
    const base = toSummary(p);
    const description = [p.summary, htmlToText(p.description ?? "")].filter(Boolean).join("\n\n");
    return {
      ...base,
      description,
      tags: (p.tags ?? []).map((t: any) => t.name),
      category: (p.category?.path ?? []).map((c: any) => c.name).join(" / ") || p.category?.name,
      images: (p.images ?? []).map((i: any) => ({ url: media(i.filePath)!, preview: previewUrl(media(i.filePath)!, 800), kind: "image" as const })),
      videos: videoLinks(p.description ?? "").map((url) => ({ url, kind: "video" as const, embed: true })),
      remixOf: (p.remixParents ?? []).map((r: any) => ({
        title: r.parentPrintName ?? undefined,
        url: r.url ?? (r.parentPrintId ? modelUrl(String(r.parentPrintId)) : ""),
      })),
      printSettings: {
        printDurationHours: p.printDuration ?? undefined,
        weightGrams: p.weight ?? undefined,
        multiMaterial: p.mmu ?? undefined,
      },
      extra: { authorship: p.authorship, pdf: media(p.pdfFilePath) },
    };
  }

  async files(id: string): Promise<ModelFile[]> {
    const fields = "id name fileSize folder note";
    const data = await gql(
      `query Files($id: ID!) {
        print(id: $id) {
          stls { ${fields} } gcodes { ${fields} printDuration layerHeight nozzleDiameter weight }
          slas { ${fields} } otherFiles { ${fields} } downloadPacks { id name fileSize fileType }
        }
      }`,
      { id },
    );
    const p = data.print;
    if (!p) throw new SiteError("printables", `Printables has no model ${id}.`, "not_found");
    const out: ModelFile[] = [];
    for (const [group, type, kind] of FILE_GROUPS) {
      for (const f of p[group] ?? []) {
        const ext = /\.([a-z0-9]+)$/i.exec(f.name ?? "")?.[1]?.toLowerCase();
        out.push({
          id: `${type}:${f.id}`,
          // Download packs come without a name.
          name: f.name || (type === "pack" ? `${String(f.fileType ?? "all").toLowerCase()}-files-${id}.zip` : `file-${f.id}`),
          kind: kind === "model" && ext === "3mf" ? "model" : kind,
          format: type === "pack" ? "zip" : ext,
          size: f.fileSize ?? undefined,
          note: [f.folder, f.note].filter(Boolean).join(" — ") || (type === "pack" ? `All ${String(f.fileType ?? "").toLowerCase()} files as a zip` : undefined),
          details:
            type === "gcode"
              ? { printDuration: f.printDuration, layerHeight: f.layerHeight, nozzle: f.nozzleDiameter, weight: f.weight }
              : undefined,
        });
      }
    }
    return out;
  }

  async downloadLink(modelId: string, fileId: string): Promise<DownloadLink> {
    const [type, id] = fileId.split(":");
    if (!type || !id) throw new SiteError("printables", `Unknown Printables file id ${fileId}; use one from list_files.`, "bad_request");
    const data = await gql(
      `mutation Link($id: ID!, $printId: ID!, $fileType: DownloadFileTypeEnum!) {
        getDownloadLink(id: $id, printId: $printId, fileType: $fileType, source: model_detail) {
          ok errors { field messages } output { link ttl }
        }
      }`,
      { id, printId: modelId, fileType: type },
    );
    const r = data.getDownloadLink;
    if (!r?.ok || !r.output?.link) {
      const why = r?.errors?.flatMap((e: any) => e.messages).join(", ") || "no link returned";
      throw new SiteError("printables", `Printables would not give a download link: ${why}`, "upstream");
    }
    const link: string = r.output.link;
    return { url: link, name: decodeURIComponent(link.split("/").pop() ?? "download"), expiresIn: r.output.ttl ?? undefined };
  }

  async comments(id: string, opts: { limit: number; cursor?: string }): Promise<Page<Comment>> {
    const offset = offsetCursor(opts.cursor);
    // The comments query has no offset argument; ask for enough and slice.
    const want = offset + opts.limit;
    const data = await gql(
      `query Comments($id: ID!, $limit: Int) {
        comments(targetObjectId: $id, targetType: print, limit: $limit) {
          id text created likesCount
          author { publicUsername handle avatarFilePath }
          replies { id text created likesCount author { publicUsername handle avatarFilePath } }
        }
      }`,
      { id, limit: want },
    );
    const all: Comment[] = (data.comments ?? []).map((c: any) => toComment(c));
    const items = all.slice(offset, want);
    return { items, next: all.length >= want ? String(want) : undefined };
  }

  async status(): Promise<SiteStatus> {
    return {
      site: "printables",
      signedIn: false,
      note: "Search, details, files, downloads and comments all work without signing in.",
    };
  }
}

function toComment(c: any): Comment {
  return {
    id: String(c.id),
    author: person(c.author),
    text: c.text ?? "",
    created: c.created ?? undefined,
    likes: c.likesCount ?? undefined,
    replyCount: c.replies?.length ?? 0,
    replies: (c.replies ?? []).map(toComment),
  };
}
