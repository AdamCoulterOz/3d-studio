// Cross-site duplicate matching: spot the same model posted on more than one
// of the three sites, so search results can show it once with "also on".
//
// Evidence, cheapest first:
//  - from search results alone: title words, designer name, and a small
//    "difference hash" of the cover picture (same photo => near-equal hash);
//  - for likely pairs only, from each model's page: links to the other site,
//    the description text, file names and exact file sizes, and the hashes of
//    the first few photos.
// Each piece adds to a score; a pair at or over MATCH_SCORE is the same model.
// Matches, the per-model fingerprints and the person's own merges and splits
// are kept in <state>/matches.json so later searches are instant.

import { promises as fs } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { request } from "./http.js";
import { parseModelUrl, type ModelSearch } from "./service.js";
import { SITES, SiteError, type ModelDetail, type ModelFile, type ModelSummary, type SiteId } from "./types.js";

export const MATCH_SCORE = 0.7;
const MAX_MODELS = 8000;
const DEEP_TTL_MS = 7 * 24 * 3600_000;
const HASH_RETRY_MS = 24 * 3600_000;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const DEEP_IMAGES = 4;
/** Only pictures from the sites' own image servers are fetched for hashing. */
const IMAGE_HOSTS = ["printables.com", "bblmw.com", "makerworld.com", "thingiverse.com"];

export interface Snap {
  site: SiteId;
  id: string;
  url: string;
  title: string;
  author?: string;
  thumbnail?: string;
}

interface Deep {
  at: number;
  /** Hashed 3-word shingles of the description. */
  sh: number[];
  /** Cross-site model pages the description links to (keys). */
  links: string[];
  /** Models this one says it is a remix of (keys). */
  rx?: string[];
  /** dHashes of the first photos. */
  imgs: string[];
  files?: { n: string; z?: number }[];
}

interface Fp {
  s: Snap;
  at: number;
  /** Cover picture dHash; "" when it couldn't be used. */
  h?: string;
  ht?: number;
  d?: Deep;
}

interface Edge {
  score: number;
  why: string[];
}

interface Store {
  v: 1;
  fp: Record<string, Fp>;
  auto: Record<string, Edge>;
  manual: Record<string, true>;
  apart: Record<string, true>;
}

export interface GroupMember extends Snap {
  key: string;
}

export interface Group {
  id: string;
  members: GroupMember[];
  why: string[];
  manual: boolean;
}

export const keyOf = (m: { site: string; id: string }) => `${m.site}:${m.id}`;

export function splitKey(key: string): { site: SiteId; id: string } {
  const i = key.indexOf(":");
  const site = key.slice(0, i) as SiteId;
  const id = key.slice(i + 1);
  if (i < 0 || !SITES.includes(site) || !id) throw new SiteError("printables", `"${key}" is not a site:id model key.`, "bad_request");
  return { site, id };
}

const pairId = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
const siteOf = (key: string) => key.slice(0, key.indexOf(":"));

// ---------- text ----------

const STOP = new Set(
  "a an and the for of to in on with by v2 v3 new my your remix remixed version 3d print printable printed stl 3mf model models file files free easy simple".split(" "),
);

export function words(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter((w) => w && (w.length > 1 || /\d/.test(w)));
}

export function titleTokens(title: string): Set<string> {
  return new Set(words(title).filter((w) => !STOP.has(w)).map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w)));
}

/**
 * The better of overlap-over-union and overlap-over-the-smaller-title. One
 * title inside a longer one counts for less: "Headphone Stand" may be any of
 * a designer's stands.
 */
export function titleSimilarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  const jaccard = inter / (a.size + b.size - inter);
  const small = Math.min(a.size, b.size);
  const contain = small >= 2 ? inter / small : 0;
  return Math.max(jaccard, contain * 0.8);
}

export function normAuthor(name?: string): string {
  return words(name ?? "").join("");
}

export function sameAuthor(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  if (a === b) return a.length >= 3;
  return Math.min(a.length, b.length) >= 5 && (a.includes(b) || b.includes(a));
}

function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function shingles(text: string, max = 600): number[] {
  const w = words(text).filter((x) => x.length > 2 && !STOP.has(x));
  const out = new Set<number>();
  for (let i = 0; i + 2 < w.length && out.size < max; i++) out.add(hash32(`${w[i]} ${w[i + 1]} ${w[i + 2]}`));
  return [...out];
}

/** Share of the shorter description that the longer one also has. */
export function overlap(a: number[], b: number[]): number {
  if (a.length < 8 || b.length < 8) return 0;
  const set = new Set(a);
  let inter = 0;
  for (const x of b) if (set.has(x)) inter++;
  return inter / Math.min(a.length, b.length);
}

// ---------- pictures ----------

const POP = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

export function hamming(a: string, b: string): number {
  if (!a || !b || a.length !== b.length) return 64;
  let d = 0;
  for (let i = 0; i < a.length; i++) d += POP[parseInt(a[i], 16) ^ parseInt(b[i], 16)];
  return d;
}

/** 64-bit difference hash of a picture, or "" for a near-blank one. */
export async function dhash(bytes: Buffer): Promise<string> {
  const base = () => sharp(bytes, { animated: false, failOn: "none" }).rotate().flatten({ background: "#ffffff" });
  let px: Buffer;
  try {
    px = await sharp(await base().trim({ threshold: 12 }).toBuffer()).greyscale().resize(9, 8, { fit: "fill" }).raw().toBuffer();
  } catch {
    px = await base().greyscale().resize(9, 8, { fit: "fill" }).raw().toBuffer();
  }
  let mean = 0;
  for (const v of px) mean += v;
  mean /= px.length;
  let variance = 0;
  for (const v of px) variance += (v - mean) ** 2;
  if (Math.sqrt(variance / px.length) < 4) return "";
  let hex = "";
  for (let row = 0; row < 8; row++) {
    let byte = 0;
    for (let col = 0; col < 8; col++) byte = (byte << 1) | (px[row * 9 + col] > px[row * 9 + col + 1] ? 1 : 0);
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function imageAllowed(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && IMAGE_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

async function hashUrl(site: SiteId, url: string): Promise<string> {
  if (!imageAllowed(url)) return "";
  const res: Response = await request(site, url, { raw: true, headers: { accept: "image/*" }, timeoutMs: 20_000 });
  if (!res.ok || Number(res.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES) {
    await res.body?.cancel();
    return "";
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length > MAX_IMAGE_BYTES ? "" : dhash(buf);
}

// ---------- scoring ----------

export interface PairFacts {
  title: number;
  /** Each title has words the other lacks ("Swing" vs "Wellraiser", "4x4" vs "5x5"): likely two models in one series. */
  clash?: boolean;
  author: boolean;
  cover?: number;
  photo?: number;
  link?: boolean;
  /** One says it is a remix of the other: related, but not the same model. */
  remix?: boolean;
  desc?: number;
  sameSize?: number;
  sameNames?: number;
}

/** Score two models from the facts known about them, with the reasons. */
export function scorePair(f: PairFacts): Edge {
  let score = 0;
  const why: string[] = [];
  const add = (n: number, reason: string) => {
    score += n;
    why.push(reason);
  };
  // A link alone isn't proof: remixes and "inspired by" notes link to other models too.
  if (f.remix) return { score: 0, why: ["one is a remix of the other"] };
  if (f.link) add(0.45, "one page links to the other");
  if (f.sameSize) add(f.sameSize > 1 ? 0.8 : 0.6, f.sameSize > 1 ? `${f.sameSize} files have exactly the same size` : "a file has exactly the same size");
  if (f.sameNames) add(f.sameNames >= 2 ? 0.4 : 0.2, f.sameNames >= 2 ? "same file names" : "a file name in common");
  const pic = Math.min(f.cover ?? 64, f.photo ?? 64);
  if (pic <= 4) add(0.6, "same photo");
  else if (pic <= 8) add(0.4, "very similar photo");
  else if (pic <= 12) add(0.15, "similar photo");
  if (f.title >= 0.9) add(0.4, "same title");
  else if (f.title >= 0.6) add(0.25, "similar title");
  else if (f.title >= 0.35) add(0.1, "some title words in common");
  if (f.author) add(0.35, "same designer name");
  if (f.clash) {
    score -= 0.3;
    why.push("but the titles differ");
  }
  if (f.desc !== undefined) {
    if (f.desc >= 0.5) add(0.5, "mostly the same description");
    // One designer reuses the same boilerplate on every model, so a partial match only counts across designers.
    else if (f.desc >= 0.25 && !f.author) add(0.2, "parts of the description match");
  }
  return { score: Math.round(Math.max(0, score) * 100) / 100, why };
}

export function titlesClash(a: Set<string>, b: Set<string>): boolean {
  let onlyA = false;
  let onlyB = false;
  for (const w of a) if (!b.has(w)) onlyA = true;
  for (const w of b) if (!a.has(w)) onlyB = true;
  let shared = false;
  for (const w of a) if (b.has(w)) shared = true;
  return shared && onlyA && onlyB;
}

/** Worth fetching both model pages to check further. */
export function isCandidate(f: PairFacts): boolean {
  return f.title >= 0.35 || f.author || (f.cover ?? 64) <= 12;
}

const fileKey = (n: string) => n.toLowerCase().replace(/\s+/g, " ").trim();
/** Names like "2x3.stl" or "part_1.stl" are on countless models; only names with some real words count. */
function distinctive(name: string): boolean {
  const stem = name.replace(/\.[a-z0-9]{2,5}$/, "");
  const letters = stem.replace(/[^a-z]/g, "").replace(/x/g, "");
  return letters.length >= 6 && !/^(model|part|print|file|untitled|plate|body|object|base|bin|box)s?$/.test(letters);
}

function fileFacts(a?: Deep["files"], b?: Deep["files"]): { sameSize: number; sameNames: number } {
  if (!a?.length || !b?.length) return { sameSize: 0, sameNames: 0 };
  const sizes = new Set(a.filter((f) => (f.z ?? 0) >= 50_000).map((f) => f.z));
  const names = new Set(a.map((f) => fileKey(f.n)).filter(distinctive));
  let sameSize = 0;
  let sameNames = 0;
  for (const f of b) {
    if ((f.z ?? 0) >= 50_000 && sizes.has(f.z)) sameSize++;
    if (names.has(fileKey(f.n))) sameNames++;
  }
  // Many shared names only count when they are most of the smaller list.
  if (sameNames >= 2 && sameNames < Math.min(a.length, b.length) / 2) sameNames = 1;
  return { sameSize, sameNames };
}

// ---------- the matcher ----------

type Ref = { site: SiteId; id: string };

export class Matcher {
  private store?: Store;
  private tokens = new Map<string, Set<string>>();
  private saving?: NodeJS.Timeout;
  private writing: Promise<void> = Promise.resolve();
  private hashing = new Map<string, Promise<void>>();
  private deepening = new Map<string, Promise<void>>();

  constructor(
    private readonly svc: ModelSearch,
    private readonly stateDir: string,
  ) {}

  private get file() {
    return path.join(this.stateDir, "matches.json");
  }

  private loading?: Promise<Store>;

  load(): Promise<Store> {
    this.loading ??= (async () => {
      let s: Store | undefined;
      try {
        s = JSON.parse(await fs.readFile(this.file, "utf8"));
      } catch {
        // first run
      }
      this.store = s?.v === 1 ? s : { v: 1, fp: {}, auto: {}, manual: {}, apart: {} };
      return this.store;
    })();
    return this.loading;
  }

  private save() {
    if (this.saving) return;
    this.saving = setTimeout(() => {
      this.saving = undefined;
      this.flush().catch((e) => console.error(`[match] save failed: ${(e as Error).message}`));
    }, 1500);
  }

  /** Writes the store to disk. Every write goes through one queue, so two never share the temp file. */
  flush(): Promise<void> {
    const run = this.writing.then(() => this.write());
    this.writing = run.catch(() => {});
    return run;
  }

  private async write(): Promise<void> {
    const s = await this.load();
    this.prune(s);
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.mkdir(this.stateDir, { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(s), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  private prune(s: Store) {
    const keys = Object.keys(s.fp);
    if (keys.length <= MAX_MODELS) return;
    const keep = new Set<string>();
    for (const p of [...Object.keys(s.manual), ...Object.keys(s.apart), ...Object.keys(s.auto)]) for (const k of p.split("|")) keep.add(k);
    const old = keys.filter((k) => !keep.has(k)).sort((a, b) => s.fp[a].at - s.fp[b].at);
    for (const k of old.slice(0, keys.length - MAX_MODELS)) {
      delete s.fp[k];
      this.tokens.delete(k);
    }
  }

  private tok(key: string, fp: Fp): Set<string> {
    let t = this.tokens.get(key);
    if (!t) {
      t = titleTokens(fp.s.title);
      this.tokens.set(key, t);
    }
    return t;
  }

  /** Note models seen in search results (no network). */
  async remember(items: ModelSummary[]): Promise<void> {
    const s = await this.load();
    const now = Date.now();
    for (const m of items) {
      const key = keyOf(m);
      const snap: Snap = { site: m.site, id: m.id, url: m.url, title: m.title, author: m.author?.name, thumbnail: m.thumbnail };
      const old = s.fp[key];
      if (old && old.s.thumbnail !== snap.thumbnail) {
        delete old.h;
        delete old.ht;
      }
      if (old && old.s.title !== snap.title) this.tokens.delete(key);
      s.fp[key] = { ...old, s: snap, at: now };
    }
    this.save();
  }

  /** Note what a model's page says (links, description, photos), when it was fetched anyway. */
  async noteDetail(detail: ModelDetail, files?: ModelFile[]): Promise<void> {
    await this.remember([detail]);
    const s = await this.load();
    const fp = s.fp[keyOf(detail)];
    if (fp.d?.files && Date.now() - fp.d.at < DEEP_TTL_MS && (!files || fp.d.files.length === files.length)) return;
    const d = await this.deepFrom(detail, files ?? fp.d?.files?.map((f) => ({ id: "", name: f.n, size: f.z, kind: "model" as const })));
    fp.d = d;
    this.rescore(keyOf(detail));
    this.save();
  }

  private async deepFrom(detail: ModelDetail, files?: ModelFile[]): Promise<Deep> {
    const links = new Set<string>();
    // Remix credits point at a different model, so only the description's own links count.
    const remixes = new Set((detail.remixOf ?? []).map((r) => parseModelUrl(r.url)).filter((r) => r).map((r) => keyOf(r!)));
    const text = detail.description ?? "";
    for (const m of text.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)) {
      const ref = parseModelUrl(m[0]);
      if (ref && ref.site !== detail.site && !remixes.has(keyOf(ref))) links.add(keyOf(ref));
    }
    const imgs: string[] = [];
    for (const img of detail.images.slice(0, DEEP_IMAGES)) {
      const h = await hashUrl(detail.site, img.preview ?? img.url).catch(() => "");
      if (h) imgs.push(h);
    }
    return {
      at: Date.now(),
      sh: shingles(`${detail.title}\n${detail.description ?? ""}`),
      links: [...links],
      rx: [...remixes],
      imgs,
      files: files?.map((f) => ({ n: f.name, z: f.size })),
    };
  }

  private facts(a: string, b: string, s: Store): PairFacts {
    const fa = s.fp[a];
    const fb = s.fp[b];
    const f: PairFacts = {
      title: titleSimilarity(this.tok(a, fa), this.tok(b, fb)),
      clash: titlesClash(this.tok(a, fa), this.tok(b, fb)),
      author: sameAuthor(normAuthor(fa.s.author), normAuthor(fb.s.author)),
    };
    if (fa.h && fb.h) f.cover = hamming(fa.h, fb.h);
    const da = fa.d;
    const db = fb.d;
    if (da?.links.includes(b) || db?.links.includes(a)) f.link = true;
    if (da?.rx?.includes(b) || db?.rx?.includes(a)) f.remix = true;
    if (da && db) {
      f.desc = overlap(da.sh, db.sh);
      let best = 64;
      const ia = [...da.imgs, ...(fa.h ? [fa.h] : [])];
      const ib = [...db.imgs, ...(fb.h ? [fb.h] : [])];
      for (const x of ia) for (const y of ib) best = Math.min(best, hamming(x, y));
      f.photo = best;
      Object.assign(f, fileFacts(da.files, db.files));
      // A remix by another designer often reuses the original's photo and title; without harder proof it's a different model.
      if (!f.author && !f.link && !f.sameSize && (da.rx?.length || db.rx?.length)) f.remix = true;
    }
    return f;
  }

  /** Pictures that turn up on many models of one site (placeholders, logos) prove nothing. */
  private commonHashes(s: Store): Set<string> {
    const seen = new Map<string, Set<string>>();
    for (const [k, fp] of Object.entries(s.fp)) {
      if (!fp.h) continue;
      const id = `${siteOf(k)}:${fp.h}`;
      let set = seen.get(id);
      if (!set) seen.set(id, (set = new Set()));
      set.add(k);
    }
    const out = new Set<string>();
    for (const [id, set] of seen) if (set.size >= 3) out.add(id.slice(id.indexOf(":") + 1));
    return out;
  }

  /** Re-score one model against every known model on the other sites. Returns pairs worth a deeper look. */
  private rescore(key: string, common?: Set<string>): string[] {
    const s = this.store!;
    const fa = s.fp[key];
    if (!fa) return [];
    const generic = common ?? this.commonHashes(s);
    const candidates: string[] = [];
    const site = siteOf(key);
    for (const other of Object.keys(s.fp)) {
      if (siteOf(other) === site) continue;
      const f = this.facts(key, other, s);
      if (f.cover !== undefined && (generic.has(fa.h!) || generic.has(s.fp[other].h!))) delete f.cover;
      const id = pairId(key, other);
      if (!isCandidate(f) && !f.link) {
        delete s.auto[id];
        continue;
      }
      const e = scorePair(f);
      if (e.score >= MATCH_SCORE) {
        s.auto[id] = e;
        // Different designers: read both pages to rule out a remix reusing the photo or title.
        if (!f.author && !(fa.d && s.fp[other].d)) candidates.push(other);
      } else {
        delete s.auto[id];
        candidates.push(other);
      }
    }
    return candidates;
  }

  private async ensureHash(key: string): Promise<void> {
    const s = await this.load();
    const fp = s.fp[key];
    if (!fp?.s.thumbnail || fp.h !== undefined) return;
    if (fp.ht && Date.now() - fp.ht < HASH_RETRY_MS) return;
    let job = this.hashing.get(key);
    if (!job) {
      job = (async () => {
        try {
          fp.h = await hashUrl(fp.s.site, fp.s.thumbnail!);
        } catch {
          fp.ht = Date.now();
        }
      })().finally(() => this.hashing.delete(key));
      this.hashing.set(key, job);
    }
    await job;
  }

  private async ensureDeep(key: string): Promise<void> {
    const s = await this.load();
    const fp = s.fp[key];
    if (!fp || (fp.d && Date.now() - fp.d.at < DEEP_TTL_MS && fp.d.files)) return;
    let job = this.deepening.get(key);
    if (!job) {
      job = (async () => {
        const { site, id } = splitKey(key);
        const adapter = this.svc.site(site);
        try {
          const [detail, files] = await Promise.all([adapter.details(id), adapter.files(id).catch(() => [] as ModelFile[])]);
          fp.d = await this.deepFrom(detail, files);
        } catch {
          fp.d = { at: Date.now(), sh: [], links: [], imgs: [], files: [] };
        }
      })().finally(() => this.deepening.delete(key));
      this.deepening.set(key, job);
    }
    await job;
  }

  /**
   * Match these models (keys from search results) against everything known.
   * Calls `onGroups` with the groups now, and again each time new evidence
   * changes them. Resolves when all checks are done or `budgetMs` runs out.
   */
  async match(keys: string[], onGroups?: (groups: Group[]) => void, opts: { budgetMs?: number; deep?: boolean } = {}): Promise<Group[]> {
    const s = await this.load();
    const wanted = [...new Set(keys)].filter((k) => s.fp[k]);
    const deadline = Date.now() + (opts.budgetMs ?? 60_000);
    let last = "";
    const emit = () => {
      const g = this.groupsFor(wanted);
      const sig = JSON.stringify(g.map((x) => x.members.map((m) => m.key)));
      if (sig !== last) {
        last = sig;
        onGroups?.(g);
      }
      return g;
    };

    // 1. What search results alone say.
    let common = this.commonHashes(s);
    for (const k of wanted) this.rescore(k, common);
    emit();

    const timeLeft = () => deadline - Date.now();
    const within = <T>(p: Promise<T>) =>
      Promise.race([p, new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, timeLeft())).unref?.())]);

    // 2. Cover pictures.
    await within(
      Promise.all(
        wanted.map((k) =>
          this.ensureHash(k).then(() => {
            common = this.commonHashes(s);
            this.rescore(k, common);
            emit();
          }),
        ),
      ),
    );
    if (timeLeft() <= 0 || opts.deep === false) {
      this.save();
      return emit();
    }

    // 3. Likely pairs: read both pages.
    const pairs = new Map<string, [string, string]>();
    for (const k of wanted) {
      for (const other of this.rescore(k, common)) {
        if (!s.apart[pairId(k, other)]) pairs.set(pairId(k, other), [k, other]);
      }
    }
    const ordered = [...pairs.values()]
      .map((p) => ({ p, f: this.facts(p[0], p[1], s) }))
      .sort((x, y) => scorePair(y.f).score - scorePair(x.f).score)
      .slice(0, 24);
    await within(
      Promise.all(
        ordered.map(async ({ p }) => {
          await Promise.all(p.map((k) => this.ensureDeep(k)));
          const e = scorePair(this.facts(p[0], p[1], s));
          if (e.score >= MATCH_SCORE) s.auto[pairId(p[0], p[1])] = e;
          else delete s.auto[pairId(p[0], p[1])];
          emit();
        }),
      ),
    );
    this.save();
    return emit();
  }

  /** Groups (two or more models) that include any of these keys. */
  groupsFor(keys: string[]): Group[] {
    const s = this.store;
    if (!s) return [];
    const parent = new Map<string, string>();
    const members = new Map<string, string[]>();
    const find = (k: string): string => {
      let p = parent.get(k) ?? k;
      if (p === k) return k;
      p = find(p);
      parent.set(k, p);
      return p;
    };
    const membersOf = (r: string) => members.get(r) ?? [r];
    const why = new Map<string, Set<string>>();
    const manual = new Set<string>();
    const join = (a: string, b: string, reasons: string[], isManual: boolean) => {
      const ra = find(a);
      const rb = find(b);
      if (ra === rb) return;
      const ma = membersOf(ra);
      const mb = membersOf(rb);
      for (const x of ma) for (const y of mb) if (s.apart[pairId(x, y)]) return;
      if (!isManual) {
        const sites = new Set(ma.map(siteOf));
        if (mb.some((y) => sites.has(siteOf(y)))) return;
      }
      parent.set(rb, ra);
      members.set(ra, [...ma, ...mb]);
      members.delete(rb);
      const w = why.get(ra) ?? new Set<string>();
      for (const r of [...(why.get(rb) ?? []), ...reasons]) w.add(r);
      why.set(ra, w);
      if (isManual || manual.has(rb)) manual.add(ra);
    };
    for (const p of Object.keys(s.manual)) {
      const [a, b] = p.split("|");
      join(a, b, ["you merged these"], true);
    }
    const autos = Object.entries(s.auto).sort((x, y) => y[1].score - x[1].score);
    for (const [p, e] of autos) {
      const [a, b] = p.split("|");
      if (s.fp[a] && s.fp[b]) join(a, b, e.why, false);
    }
    const out: Group[] = [];
    const done = new Set<string>();
    for (const k of keys) {
      const r = find(k);
      if (done.has(r)) continue;
      done.add(r);
      const ms = membersOf(r);
      if (ms.length < 2) continue;
      const order = [...ms].sort((a, b) => {
        const ia = keys.indexOf(a);
        const ib = keys.indexOf(b);
        return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib);
      });
      out.push({
        id: [...ms].sort()[0],
        members: order.filter((m) => s.fp[m]).map((m) => ({ key: m, ...s.fp[m].s })),
        why: [...(why.get(r) ?? [])],
        manual: manual.has(r),
      });
    }
    return out;
  }

  /** The group one model belongs to, if any. */
  async groupOf(ref: Ref): Promise<Group | undefined> {
    await this.load();
    return this.groupsFor([keyOf(ref)])[0];
  }

  private async known(ref: Ref): Promise<string> {
    const s = await this.load();
    const key = keyOf(ref);
    if (!s.fp[key]) {
      const detail = await this.svc.site(ref.site).details(ref.id);
      await this.remember([detail]);
    }
    return key;
  }

  /** The person says these are the same model. */
  async merge(refs: Ref[]): Promise<Group> {
    if (refs.length < 2) throw new SiteError("printables", "Pick at least two models to merge.", "bad_request");
    const keys = [];
    for (const r of refs) keys.push(await this.known(r));
    const s = this.store!;
    const all = new Set(keys);
    for (const g of this.groupsFor(keys)) for (const m of g.members) all.add(m.key);
    for (const a of all) for (const b of all) if (a !== b) delete s.apart[pairId(a, b)];
    for (let i = 1; i < keys.length; i++) s.manual[pairId(keys[0], keys[i])] = true;
    await this.flush();
    return this.groupsFor([keys[0]])[0];
  }

  /** The person says this model is not the same as the rest of its group. */
  async split(ref: Ref): Promise<Group | undefined> {
    const s = await this.load();
    const key = keyOf(ref);
    const g = this.groupsFor([key])[0];
    if (!g) return undefined;
    for (const p of Object.keys(s.manual)) if (p.split("|").includes(key)) delete s.manual[p];
    for (const m of g.members) if (m.key !== key) s.apart[pairId(key, m.key)] = true;
    await this.flush();
    return this.groupsFor(g.members.filter((m) => m.key !== key).map((m) => m.key))[0];
  }
}
