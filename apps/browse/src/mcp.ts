// MCP tools. Each call builds a fresh McpServer bound to the shared service,
// so the streamable-HTTP endpoint can run stateless behind the gateway.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { request } from "./http.js";
import { previewUrl, sniffImageType } from "./text.js";
import { AiError } from "./chatgpt.js";
import { parseModelUrl, type ModelSearch } from "./service.js";
import type { Summarizer } from "./summary.js";
import { keyOf, type Group, type Matcher } from "./matcher.js";
import { MAX_COPIES, SITES, SiteError, type ModelDetail, type SiteId } from "./types.js";
import { variantsForAgent } from "./variants.js";
import { addToWorkspace, MAX_FILES } from "./to-workspace.js";
import { WorkspaceError, type WorkspaceStore } from "@studio/workspace-store";

const VERSION = "0.1.0";
const site = z.enum(SITES as [SiteId, ...SiteId[]]);

const modelRef = {
  site: site.optional().describe("printables, makerworld or thingiverse. Not needed when url is given."),
  id: z.string().optional().describe("The model id from search_models."),
  url: z.string().optional().describe("A model page URL from any of the three sites, instead of site + id."),
};

function resolve(args: { site?: SiteId; id?: string; url?: string }): { site: SiteId; id: string } {
  if (args.url) {
    const parsed = parseModelUrl(args.url);
    if (!parsed) throw new Error("That URL is not a Printables, MakerWorld or Thingiverse model page.");
    return parsed;
  }
  if (!args.site || !args.id) throw new Error("Give either url, or both site and id.");
  return { site: args.site, id: args.id };
}

function ok(data: unknown, text?: string): CallToolResult {
  return {
    content: [{ type: "text", text: text ?? JSON.stringify(data, null, 2) }],
    structuredContent: data as Record<string, unknown>,
  };
}

function fail(error: unknown): CallToolResult {
  const e = error as Error;
  const code = e instanceof SiteError || e instanceof AiError || e instanceof WorkspaceError ? e.code : "error";
  const hint =
    code === "needs_sign_in"
      ? " Ask the person to sign in on 3D Studio's Sign-ins screen (see site_status for its address)."
      : code === "blocked"
        ? " This is the site's bot protection; the service will not try to get around it."
        : "";
  return { content: [{ type: "text", text: `Error (${code}): ${e.message}${hint}` }], isError: true };
}

async function guard(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    return fail(error);
  }
}

export interface McpOptions {
  webUrl?: string;
  maxInlineBytes: number;
  maxImageBytes: number;
  summarizer?: Summarizer;
  matcher?: Matcher;
  /** The shared 3D Studio workspaces, when this server can write to them. */
  workspaces?: WorkspaceStore;
  maxWorkspaceFileBytes?: number;
}

/**
 * A summary saved earlier for these copies, if it still matches. Never makes a new one, and
 * finishes its own reads before get_model answers, so nothing is left running afterwards.
 */
async function savedSummary(summarizer: Summarizer | undefined, refs: { site: SiteId; id: string }[], known: ModelDetail) {
  if (!summarizer) return undefined;
  const hit = await summarizer.saved(refs, known).catch(() => undefined);
  if (!hit) return undefined;
  // The variants (with real file ids) replace the AI's raw variants list, which names files only.
  const { variants: _raw, ...summary } = hit.summary;
  return { made_at: hit.createdAt, summary, ...(hit.variants?.length ? { variants: variantsForAgent(hit.variants) } : {}) };
}

const copyOf = (m: { site: SiteId; id: string; url: string; title: string }) => ({ site: m.site, id: m.id, url: m.url, title: m.title });

/** Show each group once: the first copy in the results stays, with the others under also_on. */
export function combineResults<T extends { site: SiteId; id: string }>(results: T[], groups: Group[]) {
  const byKey = new Map<string, Group>();
  for (const g of groups) for (const m of g.members) byKey.set(m.key, g);
  const seen = new Set<Group>();
  const out: (T & { also_on?: ReturnType<typeof copyOf>[]; same_because?: string[] })[] = [];
  for (const r of results) {
    const g = byKey.get(keyOf(r));
    if (!g) {
      out.push(r);
      continue;
    }
    if (seen.has(g)) continue;
    seen.add(g);
    out.push({ ...r, also_on: g.members.filter((m) => m.key !== keyOf(r)).map(copyOf), same_because: g.why });
  }
  return out;
}

export function buildMcpServer(svc: ModelSearch, opts: McpOptions): McpServer {
  const server = new McpServer(
    { name: "model-search", version: VERSION },
    {
      instructions:
        "Search Printables, MakerWorld and Thingiverse together. Start with search_models, then get_model for full details, " +
        "list_model_files for the downloadable files, list_comments for what makers said, and view_images to look at photos. " +
        "Read and judge the listing, photos and comments yourself; get_model also carries a saved_summary when the 3D Studio page has one for that model, " +
        "including its variants (the distinct versions of the design across every copy) with their files and print profiles. " +
        "A model posted on several sites shows once, with the other copies under also_on; merge_models and split_model fix wrong or missed matches. " +
        "To bring a model's files into a 3D Studio workspace, call add_to_workspace with the workspace ID: this server saves them into " +
        "the workspace's sources/ folder itself, so no file passes through you. Respect each model's licence when suggesting what to do with it. " +
        "If a site says it needs a sign-in, call site_status and ask the person to sign in on the web page it names.",
    },
  );

  server.registerTool(
    "search_models",
    {
      title: "Search models",
      description:
        "Search Printables, MakerWorld and Thingiverse at once. Returns model summaries mixed across sites (best of each site first), " +
        "plus a per-site status line so you can tell when a site failed or needs a sign-in.",
      inputSchema: {
        query: z.string().min(1).describe("What to look for, e.g. 'gridfinity 2x3 bin'."),
        sites: z.array(site).optional().describe("Limit to these sites. Default: all three."),
        limit: z.number().int().min(1).max(50).default(10).describe("Results per site."),
        sort: z.enum(["relevance", "popular", "newest", "downloads"]).default("relevance"),
        free_only: z.boolean().default(false).describe("Hide paid / points-locked models where the site says so."),
        cursor: z.string().optional().describe("The `next` value from a previous call, for the next page."),
        combine_duplicates: z.boolean().default(true).describe("Show a model posted on several sites once, with the other copies under also_on."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      guard(async () => {
        const r = await svc.search(a.query, { sites: a.sites, limit: a.limit, sort: a.sort, freeOnly: a.free_only, cursor: a.cursor });
        if (!opts.matcher || !a.combine_duplicates) return ok(r);
        await opts.matcher.remember(r.results);
        const groups = await opts.matcher.match(r.results.map(keyOf), undefined, { budgetMs: 8000 });
        return ok({ ...r, results: combineResults(r.results, groups) });
      }),
  );

  server.registerTool(
    "get_model",
    {
      title: "Get model details",
      description:
        "Full details of one model: description, author, licence, stats, tags, category, image and video links, remix sources and print settings. " +
        "When the 3D Studio page already has a summary of this model that still matches the listing, it comes back as saved_summary (with when it was made). " +
        "Its variants list sorts every copy of the model into the distinct versions of the design, each with its own files and print profiles; " +
        "their file_id, site and id work with get_download_link, download_file and add_to_workspace. " +
        "It is a helper, not evidence: still read the comments and look at the photos yourself.",
      inputSchema: modelRef,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      guard(async () => {
        const ref = resolve(a);
        const detail = await svc.site(ref.site).details(ref.id);
        void opts.matcher?.noteDetail(detail).catch(() => undefined);
        const g = await opts.matcher?.groupOf(ref);
        const out: Record<string, unknown> = g ? { ...detail, also_on: g.members.filter((m) => m.key !== keyOf(ref)).map(copyOf), same_because: g.why } : { ...detail };
        const saved = await savedSummary(opts.summarizer, g ? g.members.map((m) => ({ site: m.site, id: m.id })) : [ref], detail);
        if (saved) out.saved_summary = saved;
        return ok(out);
      }),
  );

  server.registerTool(
    "list_model_files",
    {
      title: "List model files",
      description:
        "List the files a model offers: meshes/CAD (STL, 3MF, STEP…), print profiles (MakerWorld 3MF projects with settings), G-code and zip packs. " +
        "Each has a file_id for get_download_link or download_file, and needsSignIn when the site wants an account first.",
      inputSchema: modelRef,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      guard(async () => {
        const ref = resolve(a);
        const files = await svc.site(ref.site).files(ref.id);
        return ok({ site: ref.site, id: ref.id, files });
      }),
  );

  server.registerTool(
    "get_download_link",
    {
      title: "Get a download link",
      description:
        "Get a fresh direct HTTPS link for one file. Links expire (MakerWorld after about 5 minutes), so fetch one just before use. " +
        "To put the file in a 3D Studio workspace, use add_to_workspace instead.",
      inputSchema: { ...modelRef, file_id: z.string().describe("A file_id from list_model_files.") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      guard(async () => {
        const ref = resolve(a);
        const link = await svc.site(ref.site).downloadLink(ref.id, a.file_id);
        if (link.headers) {
          return ok({ site: ref.site, id: ref.id, file_id: a.file_id, filename: link.name, note: "This link needs a sign-in header, so use download_file instead." });
        }
        return ok({ site: ref.site, id: ref.id, file_id: a.file_id, filename: link.name, url: link.url, expires_in_seconds: link.expiresIn });
      }),
  );

  server.registerTool(
    "download_file",
    {
      title: "Download a file",
      description:
        `Download one file through this server and return it inline (up to ${Math.round(opts.maxInlineBytes / 1e6)} MB), with its size and SHA-256. ` +
        "Use it to inspect a file yourself; to put a file in a 3D Studio workspace, use add_to_workspace.",
      inputSchema: { ...modelRef, file_id: z.string().describe("A file_id from list_model_files.") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      guard(async () => {
        const ref = resolve(a);
        const f = await svc.fetchFile(ref.site, ref.id, a.file_id, opts.maxInlineBytes);
        const meta = { site: ref.site, id: ref.id, file_id: a.file_id, filename: f.link.name, size_bytes: f.size, sha256: f.sha256, content_type: f.contentType };
        return {
          content: [
            { type: "text", text: JSON.stringify(meta, null, 2) },
            {
              type: "resource",
              resource: { uri: `model-search://${ref.site}/${ref.id}/${encodeURIComponent(f.link.name)}`, mimeType: f.contentType, blob: f.bytes.toString("base64") },
            },
          ],
          structuredContent: meta,
        };
      }),
  );

  if (opts.workspaces) {
    const store = opts.workspaces, maxBytes = opts.maxWorkspaceFileBytes ?? 2 * 1024 ** 3;
    server.registerTool(
      "add_to_workspace",
      {
        title: "Add a model's files to a workspace",
        description:
          "Download a model's files straight into a 3D Studio workspace's sources/ folder (workspace ID from the Workspace app), with where each came from " +
          "recorded in the workspace log. Without file_ids it adds every model and print-profile file (or the whole-model pack when there is nothing else); " +
          `name file_ids from list_model_files to pick, at most ${MAX_FILES}. Returns each saved path with its size and SHA-256, under already the files whose exact bytes were in the workspace before (not copied again; path is the existing file), and any file it skipped and why. ` +
          "Model, Slice and Print then read the files from the workspace by path.",
        inputSchema: {
          ...modelRef,
          workspace: z.string().describe("Workspace ID, like headphone-stand-7k2p."),
          file_ids: z.array(z.string()).max(MAX_FILES).optional().describe("Which files; default: the model and print-profile files."),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (a) =>
        guard(async () => {
          const ref = resolve(a);
          const r = await addToWorkspace(svc, store, { ...ref, workspace: a.workspace, fileIds: a.file_ids }, maxBytes);
          return ok(r);
        }),
    );
  }

  server.registerTool(
    "list_comments",
    {
      title: "List comments",
      description:
        "Read the comments (and MakerWorld ratings) on a model, newest first where the site allows, with replies when the site includes them. " +
        "When the same model is on several sites, comments from every copy are merged, each marked with its site.",
      inputSchema: {
        ...modelRef,
        limit: z.number().int().min(1).max(100).default(20),
        cursor: z.string().optional().describe("The `next` value from a previous call."),
        this_copy_only: z.boolean().default(false).describe("Only this site's copy, not every copy of the model."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      guard(async () => {
        const ref = resolve(a);
        const g = a.this_copy_only ? undefined : await opts.matcher?.groupOf(ref);
        if (g) {
          const page = await svc.commentsAcross(g.members.map((m) => ({ site: m.site, id: m.id })), { limit: a.limit, cursor: a.cursor });
          return ok({ site: ref.site, id: ref.id, copies: g.members.map(copyOf), ...page });
        }
        const page = await svc.site(ref.site).comments(ref.id, { limit: a.limit, cursor: a.cursor });
        return ok({ site: ref.site, id: ref.id, ...page });
      }),
  );

  server.registerTool(
    "view_images",
    {
      title: "View model images",
      description: "Return a model's pictures as images you can look at (default the first 4). Use get_model first to see how many there are.",
      inputSchema: {
        ...modelRef,
        indexes: z.array(z.number().int().min(0)).max(8).optional().describe("0-based picture numbers from get_model's images list."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      guard(async () => {
        const ref = resolve(a);
        const d = await svc.site(ref.site).details(ref.id);
        const picks = (a.indexes ?? [0, 1, 2, 3]).filter((i) => i < d.images.length);
        const content: CallToolResult["content"] = [
          { type: "text", text: `${d.title} — showing ${picks.length} of ${d.images.length} images.` },
        ];
        for (const i of picks) {
          const img = d.images[i];
          try {
            const tryFetch = async (u: string) => {
              const res: Response = await request(ref.site, u, { raw: true, headers: { accept: "image/*" } });
              const buf = Buffer.from(await res.arrayBuffer());
              return { res, buf, type: sniffImageType(buf) };
            };
            let got = await tryFetch(previewUrl(img.url));
            if ((!got.res.ok || !got.type) && previewUrl(img.url) !== img.url) got = await tryFetch(img.url);
            const { res, buf, type } = got;
            if (!res.ok || !type || buf.length > opts.maxImageBytes) {
              content.push({ type: "text", text: `Image ${i}: could not inline (${res.status}, ${type ?? "unknown type"}, ${buf.length} bytes) — ${img.url}` });
              continue;
            }
            content.push({ type: "text", text: `Image ${i}${img.caption ? ` (${img.caption})` : ""}: ${img.url}` });
            content.push({ type: "image", data: buf.toString("base64"), mimeType: type });
          } catch (error) {
            content.push({ type: "text", text: `Image ${i}: ${(error as Error).message} — ${img.url}` });
          }
        }
        if (d.videos.length) content.push({ type: "text", text: `Videos:\n${d.videos.map((v) => `- ${v.url}`).join("\n")}` });
        return { content };
      }),
  );

  if (opts.matcher) {
    const matcher = opts.matcher;
    const one = z.object(modelRef);
    server.registerTool(
      "merge_models",
      {
        title: "Mark models as the same",
        description:
          "Say that two or more models (on different sites, or the same site) are the same model, when search didn't spot it. " +
          "From then on they show as one result with also_on, and comments and summaries cover every copy. Saved on the server.",
        inputSchema: { models: z.array(one).min(2).max(MAX_COPIES).describe("Each as url, or site + id.") },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (a) => guard(async () => ok({ group: await matcher.merge(a.models.map(resolve)) })),
    );
    server.registerTool(
      "split_model",
      {
        title: "Mark a model as different",
        description: "Say that a model is NOT the same as the others it was matched with. It is taken out of its group and won't be matched with them again.",
        inputSchema: modelRef,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (a) =>
        guard(async () => {
          const ref = resolve(a);
          return ok({ removed: keyOf(ref), rest_of_group: (await matcher.split(ref)) ?? null });
        }),
    );
  }

  server.registerTool(
    "site_status",
    {
      title: "Site sign-in status",
      description: "Which sites are signed in, what works without a sign-in, the last error per site, and the web page address for signing in.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => guard(async () => ok({ web_page: opts.webUrl ?? "(not configured)", sites: await svc.statuses() })),
  );

  return server;
}
