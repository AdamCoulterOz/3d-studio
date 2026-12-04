// Model summaries: read a model's whole record (details, files and every
// comment) and ask the model behind the person's ChatGPT sign-in for one
// structured JSON summary. Results are cached per model, keyed on the parts
// that define the model itself: title, description and files list. New
// comments alone don't invalidate a summary; `refresh` forces a new one.

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { AiError, OPENAI_API, type ChatGPT } from "./chatgpt.js";
import { send } from "./http.js";
import type { ModelSearch } from "./service.js";
import type { Comment, ModelDetail, ModelFile, SiteId } from "./types.js";

const MAX_COMMENT_PAGES = 25;
const MAX_COMMENTS = 600;
const MAX_INPUT_CHARS = 150_000;

const str = { type: "string" } as const;
const nstr = { type: ["string", "null"] } as const;
const strs = { type: "array", items: str } as const;
const int = { type: "integer" } as const;
function obj(properties: Record<string, unknown>) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

/** The JSON the summary always has (strict structured output). */
export const SUMMARY_SCHEMA = obj({
  title: { ...str, description: "A clean, plain title: no emoji, no ALL CAPS, no marketing filler." },
  one_line: { ...str, description: "One sentence saying what this is." },
  description: { ...str, description: "A clean, well-organised description in plain language, from the designer's text." },
  details: obj({
    designer: nstr,
    license: nstr,
    category: nstr,
    tags: strs,
    use_cases: strs,
    dimensions: { ...nstr, description: "Size or fit information, when stated." },
    print_settings: obj({
      materials: strs,
      nozzle: nstr,
      layer_height: nstr,
      infill: nstr,
      walls: nstr,
      supports: nstr,
      orientation: nstr,
      other: strs,
    }),
    hardware_needed: { ...strs, description: "Screws, magnets, inserts and other non-printed parts." },
    assembly: nstr,
    printer_notes: { ...nstr, description: "Printer-specific notes, e.g. multi-colour/AMS, bed size, enclosure." },
  }),
  files: {
    type: "array",
    description: "Every file in the files list, in the same order, with what it is for.",
    items: obj({ name: str, purpose: str, needed: { type: "string", enum: ["required", "optional", "alternative", "reference"] }, notes: nstr }),
  },
  community: obj({
    overall: { type: "string", enum: ["positive", "mostly_positive", "mixed", "mostly_negative", "negative", "not_enough_feedback"] },
    summary: { ...str, description: "What makers say overall, in two to four sentences." },
    positives: { type: "array", items: obj({ point: str, mentions: int }) },
    issues: {
      type: "array",
      items: obj({ issue: str, severity: { type: "string", enum: ["minor", "moderate", "major"] }, mentions: int, fix: { ...nstr, description: "A fix or workaround makers suggested, if any." } }),
    },
    tips: { ...strs, description: "Practical tips makers shared." },
  }),
  copies: {
    type: "array",
    description: "One entry per listing given, in order: what is different about that copy (files, versions, settings, extras), or that it matches the others.",
    items: obj({ site: str, url: str, notes: str }),
  },
  comments_read: int,
});

const INSTRUCTIONS = `You summarise one 3D-printable model for a maker deciding whether to print it.
The same model is sometimes posted on more than one site. You then get every copy's listing, files and comments: treat them as one model, combine what all of them say, and use "copies" to note what differs between them.
Use only the listing text, files lists, comments and photos given. Never invent settings, sizes or files. Use the photos to understand what the model is and how it looks printed.
Write in plain, simple English. Use null or an empty list when something isn't stated.
For "files", cover every listed file and say what each one is for (e.g. the main part, a variant size, a test piece, a print profile). A file that appears on several copies is listed once.
For "community", read every comment from every copy. Group repeated points and count roughly how many comments raise each one in "mentions".
Put real problems (failed prints, bad fit, missing parts, errors in the files) in "issues", with any fix makers suggested.
Ignore spam, thanks-only and off-topic comments, but count them in comments_read.
If there are fewer than about three substantive comments, use "not_enough_feedback".`;

export interface ModelSummaryResult {
  site: SiteId;
  id: string;
  /** Every copy summarised together, when the model is on more than one site. */
  copies?: Ref[];
  cached: boolean;
  createdAt: string;
  model: string;
  summary: Record<string, unknown>;
}

type Ref = { site: SiteId; id: string };
const MAX_PHOTOS = 6;

function cacheKey(refs: Ref[]): string {
  return refs.length === 1 ? `${refs[0].site}:${refs[0].id}` : refs.map((r) => `${r.site}:${r.id}`).sort().join("+");
}

interface CacheEntry {
  fingerprint: string;
  createdAt: string;
  model: string;
  summary: Record<string, unknown>;
}

export function fingerprint(detail: Pick<ModelDetail, "title" | "description">, files: Pick<ModelFile, "id" | "name" | "size">[]): string {
  const list = files.map((f) => [f.id, f.name, f.size ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash("sha256").update(JSON.stringify({ t: detail.title.trim(), d: (detail.description ?? "").trim(), f: list })).digest("hex");
}

function groupFingerprint(copies: { detail: ModelDetail; files: ModelFile[] }[]): string {
  if (copies.length === 1) return fingerprint(copies[0].detail, copies[0].files);
  return createHash("sha256").update(copies.map((c) => fingerprint(c.detail, c.files)).join("+")).digest("hex");
}

function commentLines(list: Comment[], depth = 0): string[] {
  const out: string[] = [];
  for (const c of list) {
    const meta = [c.author?.name ?? "someone", c.created?.slice(0, 10), c.rating ? `${c.rating}★` : "", c.likes ? `${c.likes} likes` : ""].filter(Boolean).join(", ");
    out.push(`${"  ".repeat(depth)}- (${meta}) ${c.text.replace(/\s+/g, " ").trim()}`);
    if (c.replies?.length) out.push(...commentLines(c.replies, depth + 1));
  }
  return out;
}

/** The JSON object in a reply, even if the model wrapped it in a code fence or text. */
export function extractJson(text: string): string {
  const t = text.trim();
  if (t.startsWith("{")) return t;
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  return start >= 0 && end > start ? t.slice(start, end + 1) : t;
}

export function parseSse(text: string): { output?: string; error?: { code?: string; message?: string } } {
  let delta = "";
  let done: string | undefined;
  for (const block of text.split(/\n\n/)) {
    const data = block
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .join("\n");
    if (!data || data === "[DONE]") continue;
    let ev: any;
    try {
      ev = JSON.parse(data);
    } catch {
      continue;
    }
    if (ev.type === "response.output_text.delta") delta += ev.delta ?? "";
    else if (ev.type === "response.output_text.done") done = ev.text;
    else if (ev.type === "response.completed" && !done && !delta) {
      const parts = (ev.response?.output ?? []).flatMap((o: any) => o?.content ?? []).filter((c: any) => c?.type === "output_text");
      if (parts.length) done = parts.map((c: any) => c.text).join("");
    }
    else if (ev.type === "response.failed" || ev.type === "error") {
      const e = ev.response?.error ?? ev.error ?? ev;
      return { error: { code: e.code, message: e.message } };
    }
  }
  return { output: done ?? (delta || undefined) };
}

/**
 * Model ids from a /models reply. With a ChatGPT sign-in it answers
 * {"models":[{"slug":…,"visibility":…}]}; with an API key, the usual
 * {"data":[{"id":…}]}. Entries marked hidden are left out.
 */
export function modelIds(data: any): string[] {
  const raw: any[] = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
  const items = raw
    .map((m) => ({ id: typeof m === "string" ? m : (m?.slug ?? m?.id), visibility: m?.visibility }))
    .filter((m) => typeof m.id === "string" && m.id !== "");
  const shown = items.filter((m) => m.visibility === undefined || m.visibility === "list");
  return [...new Set((shown.length ? shown : items).map((m) => m.id))];
}

export class Summarizer {
  private inFlight = new Map<string, Promise<ModelSummaryResult>>();
  private cache?: Record<string, CacheEntry>;
  private writing: Promise<void> = Promise.resolve();
  private listedModel?: string;

  constructor(
    private readonly svc: ModelSearch,
    private readonly ai: ChatGPT,
    private readonly stateDir: string,
    private readonly modelOverride?: string,
  ) {}

  private get file() {
    return path.join(this.stateDir, "summaries.json");
  }

  private async load(): Promise<Record<string, CacheEntry>> {
    if (this.cache) return this.cache;
    try {
      this.cache = JSON.parse(await fs.readFile(this.file, "utf8"));
    } catch {
      this.cache = {};
    }
    return this.cache!;
  }

  private async store(key: string, entry: CacheEntry) {
    const cache = await this.load();
    cache[key] = entry;
    this.writing = this.writing.then(async () => {
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.mkdir(this.stateDir, { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(cache), { mode: 0o600 });
      await fs.rename(tmp, this.file);
    });
    await this.writing;
  }

  /** The cached summary when it still matches, without calling the AI. */
  async cached(site: SiteId, id: string): Promise<ModelSummaryResult | undefined> {
    return this.cachedGroup([{ site, id }]);
  }

  async cachedGroup(refs: Ref[]): Promise<ModelSummaryResult | undefined> {
    const copies = await Promise.all(refs.map((r) => this.read(r)));
    const fp = groupFingerprint(copies);
    const hit = (await this.load())[cacheKey(refs)];
    if (hit && hit.fingerprint === fp) return this.result(refs, true, hit);
    return undefined;
  }

  summarize(site: SiteId, id: string, opts: { refresh?: boolean } = {}): Promise<ModelSummaryResult> {
    return this.summarizeGroup([{ site, id }], opts);
  }

  /** One summary across every copy of a model (the same model on several sites). */
  summarizeGroup(refs: Ref[], opts: { refresh?: boolean } = {}): Promise<ModelSummaryResult> {
    if (!refs.length) throw new AiError("Nothing to summarise.", "upstream");
    const key = cacheKey(refs);
    let job = this.inFlight.get(key);
    if (!job) {
      job = this.run(refs, opts.refresh ?? false).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, job);
    }
    return job;
  }

  private result(refs: Ref[], cached: boolean, e: CacheEntry): ModelSummaryResult {
    return { site: refs[0].site, id: refs[0].id, ...(refs.length > 1 ? { copies: refs } : {}), cached, createdAt: e.createdAt, model: e.model, summary: e.summary };
  }

  private async read(ref: Ref): Promise<{ ref: Ref; detail: ModelDetail; files: ModelFile[] }> {
    const adapter = this.svc.site(ref.site);
    const [detail, files] = await Promise.all([adapter.details(ref.id), adapter.files(ref.id).catch(() => [] as ModelFile[])]);
    return { ref, detail, files };
  }

  private async allComments(ref: Ref, max: number): Promise<Comment[]> {
    const adapter = this.svc.site(ref.site);
    const comments: Comment[] = [];
    let cursor: string | undefined;
    for (let pageNo = 0; pageNo < MAX_COMMENT_PAGES && comments.length < max; pageNo++) {
      const page = await adapter.comments(ref.id, { limit: 50, cursor }).catch(() => undefined);
      if (!page) break;
      comments.push(...page.items);
      if (!page.next || !page.items.length) break;
      cursor = page.next;
    }
    return comments;
  }

  private async run(refs: Ref[], refresh: boolean): Promise<ModelSummaryResult> {
    const copies = await Promise.all(refs.map((r) => this.read(r)));
    const fp = groupFingerprint(copies);
    const key = cacheKey(refs);
    const hit = (await this.load())[key];
    if (!refresh && hit && hit.fingerprint === fp) return this.result(refs, true, hit);

    const perCopy = Math.ceil(MAX_COMMENTS / copies.length);
    const comments = await Promise.all(copies.map((c) => this.allComments(c.ref, perCopy)));
    const many = copies.length > 1;
    const heads = copies.map(({ ref, detail, files }, i) => {
      const listing = {
        site: ref.site,
        url: detail.url,
        title: detail.title,
        designer: detail.author?.name,
        license: detail.license,
        category: detail.category,
        tags: detail.tags,
        published: detail.published,
        stats: detail.stats,
        remix_of: detail.remixOf,
        print_settings: detail.printSettings,
        extra: detail.extra,
      };
      const fileList = files.map((f) => ({ name: f.name, kind: f.kind, format: f.format, size: f.size, note: f.note, details: f.details }));
      const label = many ? `COPY ${i + 1} OF ${copies.length} (${ref.site}) ` : "";
      return `${label}LISTING:\n${JSON.stringify(listing, null, 1)}\n\n${label}DESCRIPTION:\n${detail.description ?? "(none)"}\n\n${label}FILES:\n${JSON.stringify(fileList, null, 1)}\n\n`;
    });
    const room = Math.max(0, MAX_INPUT_CHARS - heads.join("").length - 400 * copies.length);
    const share = Math.floor(room / copies.length);
    const parts = copies.map(({ ref, detail }, i) => {
      let text = commentLines(comments[i]).join("\n");
      let note = "";
      if (text.length > share) {
        text = text.slice(0, share);
        note = " (cut short: only the first comments fit)";
      }
      const label = many ? `COPY ${i + 1} (${ref.site}) ` : "";
      return `${heads[i]}${label}COMMENTS (${comments[i].length} read${detail.stats.comments ? ` of about ${detail.stats.comments}` : ""}${note}):\n${text || "(none)"}`;
    });
    const input = parts.join("\n\n----------\n\n");

    // A few photos, taken in turn from each copy.
    const photos: string[] = [];
    for (let i = 0; photos.length < MAX_PHOTOS && copies.some((c) => i < c.detail.images.length); i++) {
      for (const c of copies) {
        const img = c.detail.images[i];
        if (img && photos.length < MAX_PHOTOS && /^https:/.test(img.preview ?? img.url)) photos.push(img.preview ?? img.url);
      }
    }

    const { output, model } = await this.ask(input, photos);
    let summary: Record<string, unknown>;
    try {
      summary = JSON.parse(output);
    } catch {
      throw new AiError("The summary came back in an unexpected shape. Try again.", "upstream");
    }
    const entry: CacheEntry = { fingerprint: fp, createdAt: new Date().toISOString(), model, summary };
    await this.store(key, entry);
    return this.result(refs, false, entry);
  }

  private settingsCache?: { summaryModel?: string };

  private get settingsFile() {
    return path.join(this.stateDir, "settings.json");
  }

  private async settings(): Promise<{ summaryModel?: string }> {
    if (this.settingsCache) return this.settingsCache;
    try {
      this.settingsCache = JSON.parse(await fs.readFile(this.settingsFile, "utf8"));
    } catch {
      this.settingsCache = {};
    }
    return this.settingsCache!;
  }

  /** The model picked on the web page, saved for both the page and the MCP. Empty means automatic. */
  async setModel(model: string | undefined): Promise<void> {
    const next = { ...(await this.settings()), summaryModel: model || undefined };
    const tmp = `${this.settingsFile}.${process.pid}.tmp`;
    await fs.mkdir(this.stateDir, { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
    await fs.rename(tmp, this.settingsFile);
    this.settingsCache = next;
    this.listedModel = undefined;
  }

  /** What the person's sign-in can use, and which one summaries use now. */
  async modelChoice(): Promise<{ models: string[]; selected?: string; fixedBy?: "env"; auto?: string }> {
    const { token } = await this.ai.bearer();
    const models = await this.listModels(token);
    const saved = (await this.settings()).summaryModel;
    return {
      models,
      selected: this.modelOverride ?? saved,
      fixedBy: this.modelOverride ? "env" : undefined,
      auto: this.listedModel ?? models[0],
    };
  }

  private async listModels(token: string): Promise<string[]> {
    try {
      const res = await send(new URL(`${OPENAI_API}/models`), {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      let data: any = {};
      try {
        data = JSON.parse(text);
      } catch {
        // logged below
      }
      const ids = modelIds(data);
      console.error(`[summary] /models answered ${res.status}: ${ids.length ? ids.join(", ") : text.slice(0, 300)}`);
      return ids;
    } catch (error) {
      console.error(`[summary] /models failed: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * Models to try, best first: the env override or the saved pick, else what
   * /v1/models lists for this sign-in, in its order. Nothing is hard-coded.
   * The first one that answers is remembered.
   */
  private async candidates(token: string): Promise<string[]> {
    if (this.modelOverride) return [this.modelOverride];
    const saved = (await this.settings()).summaryModel;
    if (saved) return [saved];
    if (this.listedModel) return [this.listedModel];
    const listed = await this.listModels(token);
    if (!listed.length) throw new AiError("OpenAI didn't list any models for your ChatGPT sign-in, so there's nothing to summarise with.", "upstream");
    return listed;
  }

  private async ask(input: string, photos: string[] = []): Promise<{ output: string; model: string }> {
    const { token } = await this.ai.bearer();
    const models = await this.candidates(token);
    let lastError = "";
    let plainJson = false;
    let inlineInstructions = false;
    let withPhotos = photos.length > 0;
    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      const rules = plainJson ? `${INSTRUCTIONS}\n\nReply with only one JSON object that matches this JSON Schema, and nothing else:\n${JSON.stringify(SUMMARY_SCHEMA)}` : INSTRUCTIONS;
      const res = await send(new URL(`${OPENAI_API}/responses`), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, accept: "text/event-stream", "content-type": "application/json", "user-agent": "model-search-mcp/0.1" },
        body: JSON.stringify({
          model,
          ...(inlineInstructions ? {} : { instructions: rules }),
          // The ChatGPT sign-in only takes a list of input items, not a bare string.
          input: [
            ...(inlineInstructions ? [{ type: "message", role: "developer", content: [{ type: "input_text", text: rules }] }] : []),
            {
              type: "message",
              role: "user",
              content: [
                { type: "input_text", text: input },
                ...(withPhotos ? photos.map((url) => ({ type: "input_image", image_url: url, detail: "low" })) : []),
              ],
            },
          ],
          ...(plainJson ? {} : { text: { format: { type: "json_schema", name: "model_summary", strict: true, schema: SUMMARY_SCHEMA } } }),
          store: false,
          stream: true,
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(240_000),
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = text.slice(0, 300);
        let code = "";
        try {
          const e = JSON.parse(text).error ?? {};
          msg = e.message ?? msg;
          code = String(e.code ?? e.param ?? "");
          if (!e.message && JSON.parse(text).detail) msg = String(JSON.parse(text).detail);
        } catch {
          // keep the raw text
        }
        console.error(`[summary] ${model}: ${res.status} ${code} ${msg}`);
        if (res.status === 401) throw new AiError(`OpenAI refused the sign-in (${msg}). Sign in with ChatGPT again on the web page.`, "not_signed_in");
        // Structured output not accepted here: ask for the JSON in the instructions instead, same model.
        if (!plainJson && res.status === 400 && /text\.format|json_schema|response_format|schema/i.test(`${code} ${msg}`)) {
          plainJson = true;
          i--;
          continue;
        }
        // Photos not accepted (or one couldn't be fetched): summarise from the text alone.
        if (withPhotos && res.status === 400 && /image/i.test(`${code} ${msg}`)) {
          withPhotos = false;
          i--;
          continue;
        }
        // Instructions not accepted: send them as a developer message instead, same model.
        if (!inlineInstructions && res.status === 400 && /instructions/i.test(`${code} ${msg}`)) {
          inlineInstructions = true;
          i--;
          continue;
        }
        // A model this sign-in can't use: try the next one.
        if (models.length > 1 && (res.status === 400 || res.status === 403 || res.status === 404) && /model/i.test(`${code} ${msg}`)) {
          lastError = msg;
          continue;
        }
        throw new AiError(`OpenAI answered ${res.status}: ${msg}`, "upstream");
      }
      const out = extractJson(this.readSse(text));
      this.listedModel = model;
      return { output: out, model };
    }
    throw new AiError(`None of the models your sign-in lists would answer (${lastError}). Pick one under Sign-ins.`, "upstream");
  }

  private readSse(text: string): string {
    const parsed = parseSse(text);
    if (parsed.error) {
      const limit = /usage_limit|usage_unavailable/.test(parsed.error.code ?? "");
      throw new AiError(
        limit ? "Your ChatGPT plan's usage limit for other apps is used up for now. Try again later." : `The summary failed: ${parsed.error.message ?? parsed.error.code}`,
        limit ? "usage_limit" : "upstream",
      );
    }
    if (!parsed.output) throw new AiError("The summary came back empty. Try again.", "upstream");
    return parsed.output;
  }
}
