// Variants: the AI summary sorts a model's listings and files into the distinct
// versions of the design (variants), each with its own files and print
// profiles. The AI only names things (listing keys and file names); this file
// joins those names back to the real listings, so every file carries its real
// id for downloads and every variant gets its listings' own photos.

import type { Media, ModelDetail, ModelFile, SiteId } from "./types.js";

export interface Copy {
  ref: { site: SiteId; id: string };
  detail: ModelDetail;
  files: ModelFile[];
}

export interface VariantFile {
  site: SiteId;
  model_id: string;
  file: ModelFile;
  purpose?: string;
  needed?: string;
  notes?: string | null;
}

export interface Plate {
  index: number;
  name?: string;
  picture?: string;
  objects?: string[];
}

export interface VariantProfile {
  name: string;
  site: SiteId;
  model_id: string;
  printer?: string | null;
  material?: string | null;
  layer_height?: string | null;
  print_time?: string | null;
  filament_used?: string | null;
  plates?: number | null;
  notes?: string | null;
  also_fits?: string[];
  plate_list?: Plate[];
  photos?: string[];
  files: VariantFile[];
}

export interface Variant {
  name: string;
  summary: string;
  best_for?: string | null;
  recommended: boolean;
  details: { label: string; value: string }[];
  hardware: string[];
  watch_outs: string[];
  listings: { site: SiteId; id: string; url: string; title: string; author?: string }[];
  photos: Media[];
  files: VariantFile[];
  profiles: VariantProfile[];
}

const keyOf = (r: { site: string; id: string }) => `${r.site}:${r.id}`;
const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();
const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string" && v.trim() !== "") : []);
const obj = (x: unknown): Record<string, any> => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, any>) : {});

/** Find a listed file by the name the AI gave: exact, then case-insensitive, then without the extension. */
function findFile(files: ModelFile[], name: unknown, id?: unknown): ModelFile | undefined {
  // The id is exact: two files can share a name in different folders.
  const byId = typeof id === "string" && id ? files.find((f) => f.id === id) : undefined;
  if (byId) return byId;
  const want = norm(name);
  if (!want) return undefined;
  const bare = (s: string) => s.replace(/\.[a-z0-9]{1,6}$/i, "");
  return files.find((f) => f.name === name) ?? files.find((f) => norm(f.name) === want) ?? files.find((f) => bare(norm(f.name)) === bare(want));
}

/**
 * The summary's variants joined to the real listings and files. Unknown listing keys and
 * file names are dropped. Files the AI left out are added to the first variant that has
 * their listing, so nothing listed goes missing. Returns [] when the summary has no variants.
 */
export function resolveVariants(summary: Record<string, unknown> | undefined, copies: Copy[]): Variant[] {
  const raw = Array.isArray(summary?.variants) ? (summary!.variants as unknown[]).map(obj) : [];
  if (!raw.length || !copies.length) return [];
  const kk = (r: { site: string; id: string }) => norm(keyOf(r));
  const byKey = new Map(copies.map((c) => [kk(c.ref), c]));
  const used = new Set<string>(); // "site:id|fileId"
  const fileOf = (c: Copy, f: ModelFile, extra: Partial<VariantFile> = {}): VariantFile => {
    used.add(`${keyOf(c.ref)}|${f.id}`);
    return { site: c.ref.site, model_id: c.ref.id, file: f, ...extra };
  };
  const lookup = (key: unknown) => byKey.get(norm(key));

  const out: Variant[] = raw.map((v) => {
    const listings = [...new Set(strs(v.listings).map((k) => lookup(k)).filter((c): c is Copy => Boolean(c)))];
    const files: VariantFile[] = [];
    for (const f of Array.isArray(v.files) ? v.files.map(obj) : []) {
      const c = lookup(f.listing) ?? (listings.length === 1 ? listings[0] : undefined);
      const file = c && findFile(c.files, f.name, f.file_id);
      if (!c || !file || files.some((x) => x.file.id === file.id && x.site === c.ref.site && x.model_id === c.ref.id)) continue;
      if (!listings.includes(c)) listings.push(c);
      files.push(fileOf(c, file, { purpose: f.purpose || undefined, needed: f.needed || undefined, notes: f.notes ?? null }));
    }
    const profiles: VariantProfile[] = [];
    for (const p of Array.isArray(v.profiles) ? v.profiles.map(obj) : []) {
      const c = lookup(p.listing) ?? (listings.length === 1 ? listings[0] : undefined);
      if (!c) continue;
      const pf: VariantFile[] = [];
      for (const f of Array.isArray(p.files) ? p.files.map(obj) : []) {
        const file = findFile(c.files, f.name, f.file_id);
        if (file && !pf.some((x) => x.file.id === file.id)) pf.push(fileOf(c, file, { purpose: f.purpose || undefined }));
      }
      // A profile whose files the AI left out gets the file named like it.
      // Failing that, the listing's next print profile no other profile has taken.
      if (!pf.length) {
        const file = findFile(c.files, p.name) ?? findFile(c.files, `${p.name}.3mf`) ?? c.files.find((f) => f.kind === "profile" && !used.has(`${keyOf(c.ref)}|${f.id}`));
        if (file) pf.push(fileOf(c, file));
      }
      if (!pf.length) continue;
      if (!listings.includes(c)) listings.push(c);
      const dt = obj(pf.find((x) => x.file.kind === "profile")?.file.details ?? pf[0].file.details);
      profiles.push({
        name: String(p.name || pf[0].file.name),
        site: c.ref.site,
        model_id: c.ref.id,
        printer: p.printer ?? dt.printer ?? null,
        material: p.material ?? null,
        layer_height: p.layer_height ?? null,
        print_time: p.print_time ?? dt.printTime ?? null,
        filament_used: p.filament_used ?? (dt.weightGrams ? `${dt.weightGrams} g` : null),
        plates: typeof p.plates === "number" ? p.plates : typeof dt.plates === "number" ? dt.plates : null,
        notes: p.notes ?? null,
        ...(strs(dt.alsoFits).length ? { also_fits: strs(dt.alsoFits) } : {}),
        ...(Array.isArray(dt.plateList) && dt.plateList.length ? { plate_list: dt.plateList as Plate[] } : {}),
        ...(strs(dt.photos).length ? { photos: strs(dt.photos) } : {}),
        files: pf,
      });
    }
    return {
      name: String(v.name || listings[0]?.detail.title || "Variant"),
      summary: String(v.summary ?? ""),
      best_for: v.best_for ?? null,
      recommended: v.recommended === true,
      details: (Array.isArray(v.details) ? v.details.map(obj) : []).filter((d) => d.label && d.value).map((d) => ({ label: String(d.label), value: String(d.value) })),
      hardware: strs(v.hardware),
      watch_outs: strs(v.watch_outs),
      listings: listings.map((c) => ({ site: c.ref.site, id: c.ref.id, url: c.detail.url, title: c.detail.title, ...(c.detail.author?.name ? { author: c.detail.author.name } : {}) })),
      photos: [],
      files,
      profiles,
    } satisfies Variant;
  }).filter((v) => v.listings.length);

  // Listings no variant claimed become a variant of their own, so no listing is lost.
  for (const c of copies) {
    if (out.some((v) => v.listings.some((l) => l.site === c.ref.site && l.id === c.ref.id))) continue;
    out.push({ name: c.detail.title, summary: "", best_for: null, recommended: false, details: [], hardware: [], watch_outs: [], listings: [{ site: c.ref.site, id: c.ref.id, url: c.detail.url, title: c.detail.title, ...(c.detail.author?.name ? { author: c.detail.author.name } : {}) }], photos: [], files: [], profiles: [] });
  }

  for (const v of out) {
    // Files the AI left out go to the first variant with their listing.
    for (const l of v.listings) {
      const c = byKey.get(kk(l))!;
      for (const f of c.files) {
        if (used.has(`${keyOf(c.ref)}|${f.id}`)) continue;
        if (f.kind === "profile" || f.kind === "gcode") {
          const dt = obj(f.details);
          v.profiles.push({ name: f.name.replace(/\.3mf$/i, ""), site: c.ref.site, model_id: c.ref.id, printer: dt.printer ?? null, print_time: dt.printTime ?? null, filament_used: dt.weightGrams ? `${dt.weightGrams} g` : null, plates: typeof dt.plates === "number" ? dt.plates : null, ...(strs(dt.alsoFits).length ? { also_fits: strs(dt.alsoFits) } : {}), ...(Array.isArray(dt.plateList) && dt.plateList.length ? { plate_list: dt.plateList as Plate[] } : {}), files: [fileOf(c, f)] });
        } else v.files.push(fileOf(c, f));
      }
    }
    // Photos: the variant's own listings, in turn, then its profiles' photos.
    const seen = new Set<string>();
    const add = (m: Media) => { if (!seen.has(m.url)) { seen.add(m.url); v.photos.push(m); } };
    for (const l of v.listings) for (const m of byKey.get(kk(l))!.detail.images) add(m);
    for (const p of v.profiles) for (const u of p.photos ?? []) add({ url: u, kind: "image", caption: p.name });
  }
  if (out.length && !out.some((v) => v.recommended)) out[0].recommended = true;
  return out;
}

/** A compact form for the MCP: names, facts and file ids, without photo links or file details. */
export function variantsForAgent(variants: Variant[]) {
  const file = (f: VariantFile) => ({
    site: f.site,
    id: f.model_id,
    file_id: f.file.id,
    name: f.file.name,
    ...(f.purpose ? { purpose: f.purpose } : {}),
    ...(f.needed ? { needed: f.needed } : {}),
    ...(f.notes ? { notes: f.notes } : {}),
    ...(f.file.unavailable ? { unavailable: f.file.unavailable } : {}),
  });
  return variants.map((v) => ({
    name: v.name,
    summary: v.summary,
    ...(v.best_for ? { best_for: v.best_for } : {}),
    recommended: v.recommended,
    listings: v.listings,
    ...(v.details.length ? { details: v.details } : {}),
    ...(v.hardware.length ? { hardware: v.hardware } : {}),
    ...(v.watch_outs.length ? { watch_outs: v.watch_outs } : {}),
    photo_count: v.photos.length,
    files: v.files.map(file),
    profiles: v.profiles.map((p) => ({
      name: p.name,
      site: p.site,
      id: p.model_id,
      ...Object.fromEntries(Object.entries({ printer: p.printer, material: p.material, layer_height: p.layer_height, print_time: p.print_time, filament_used: p.filament_used, plates: p.plates, notes: p.notes }).filter(([, x]) => x != null && x !== "")),
      ...(p.also_fits?.length ? { also_fits: p.also_fits } : {}),
      ...(p.plate_list?.length ? { plate_contents: p.plate_list.map((x) => [x.name, x.objects?.join(", ")].filter(Boolean).join(": ")).filter(Boolean) } : {}),
      files: p.files.map(file),
    })),
  }));
}
