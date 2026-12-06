/**
 * A setup: one typed description of a printer as it is, or as it would be when a
 * job prints. Which nozzles are fitted, which build plate, and which reel sits on
 * which feed path. Print builds it from what the printer and the Bambu account
 * report plus the person's record of owned hardware; nothing about a particular
 * printer is written down anywhere else.
 *
 * Everything here is pure. Names are the same in every tool: `nozzle` is `left`
 * or `right` as seen from the front of the printer (`main` on a one-nozzle
 * printer), `source` is where filament comes from (`ams1.slot4`, `ams_ht1`,
 * `external.left`), and a value Print cannot tell is `unknown`.
 */
import { DRYING_CATALOG } from "../drying/catalog.js";
import { plateKey } from "../queue/equipment.js";
import type { PrinterEquipment } from "../queue/store.js";

export type NozzleName = "left" | "right" | "main";
export type NozzleRole = "main" | "auxiliary";
export type NozzleDrive = "direct" | "bowden";
export const NOZZLE_MATERIALS = ["hardened_steel", "stainless_steel", "brass", "tungsten_carbide"] as const;
export type NozzleMaterial = typeof NOZZLE_MATERIALS[number];
export const NOZZLE_FLOWS = ["standard", "high_flow", "hybrid", "tpu_high_flow", "e3d_high_flow", "extra_high_flow"] as const;
export type NozzleFlow = typeof NOZZLE_FLOWS[number];
export const BUILD_PLATES = ["textured_pei", "smooth_pei", "engineering", "cool", "supertack"] as const;
export type BuildPlate = typeof BUILD_PLATES[number];
export const NOZZLE_DIAMETERS_MM = [0.2, 0.4, 0.6, 0.8] as const;
export type SourceState = "ready" | "empty" | "drying" | "busy" | "unknown";

export interface SetupNozzle {
  nozzle: NozzleName;
  role: NozzleRole;
  drive: NozzleDrive;
  diameter_mm: number | "unknown";
  material: NozzleMaterial | "unknown";
  flow: NozzleFlow | "unknown";
}

export interface Reel {
  /** The reel's ID in the account filament library; null for a reel the library does not know. */
  reel_id: string | null;
  material: string | null;
  product: string | null;
  /** The maker's catalogue code for the product, which the slicer picks its filament preset by; null when not known. */
  product_id: string | null;
  /** #RRGGBB. */
  colour: string | null;
  remaining_g: number | null;
}

export interface SetupSource {
  source: string;
  /** The nozzles this source can feed as the printer is wired now. */
  feeds: NozzleName[];
  state: SourceState;
  reel: Reel | null;
}

export interface Setup {
  printer: string;
  model: string;
  build_plate: BuildPlate | "unknown";
  nozzles: SetupNozzle[];
  sources: SetupSource[];
  observed_at: string;
}

/** Everything the person owns that the printer could be given. */
export interface PossibleSetup {
  printer: string;
  model: string;
  build_plates: BuildPlate[];
  nozzles: Array<{ nozzle: NozzleName; role: NozzleRole; drive: NozzleDrive; diameters_mm: number[] }>;
  sources: Array<{ source: string; feeds: NozzleName[] }>;
  /** Every reel in the filament library, with the source it is loaded in now, if any. */
  reels: Array<Reel & { loaded_in: string | null }>;
}

export interface SetupChange {
  build_plate?: BuildPlate;
  nozzles?: Array<{ nozzle: NozzleName; diameter_mm?: number; material?: NozzleMaterial; flow?: NozzleFlow }>;
  /** Put a library reel on a source, or empty it with reel_id null. */
  sources?: Array<{ source: string; reel_id: string | null }>;
}

/** Why a target setup cannot exist: the field, the value asked for and what would be accepted. */
export interface SetupReason {
  field: string;
  value: unknown;
  expected: unknown;
  message: string;
}

/**
 * How to read each printer model's report. The printer numbers its nozzles; which
 * side each number is on, which one is the main nozzle and how it is driven are
 * facts of the model, taken from the slicer's own machine preset for it
 * (`extruder_type`, `master_extruder_id` and `physical_extruder_map`). On the X2D
 * the main, direct-drive nozzle is on the left; on the H2D family it is on the
 * right. A model not listed has one nozzle.
 */
interface NozzleLayout { id: number; nozzle: NozzleName; role: NozzleRole; drive: NozzleDrive }
const RIGHT_MAIN: NozzleLayout[] = [
  { id: 1, nozzle: "left", role: "auxiliary", drive: "direct" },
  { id: 0, nozzle: "right", role: "main", drive: "direct" },
];
const LAYOUTS: Readonly<Record<string, NozzleLayout[]>> = {
  x2d: [
    { id: 1, nozzle: "left", role: "main", drive: "direct" },
    { id: 0, nozzle: "right", role: "auxiliary", drive: "bowden" },
  ],
  h2d: RIGHT_MAIN, h2dpro: RIGHT_MAIN, h2c: RIGHT_MAIN,
};
const ONE_NOZZLE: NozzleLayout[] = [{ id: 0, nozzle: "main", role: "main", drive: "direct" }];

const modelKey = (model: string) => model.trim().toLowerCase().replace(/[\s_-]/g, "");
export const nozzleLayout = (model: string): NozzleLayout[] => LAYOUTS[modelKey(model)] ?? ONE_NOZZLE;
/** The printer's own number for a nozzle, for the tools that talk to the printer. */
export function nozzleId(model: string, nozzle: NozzleName): number | undefined {
  return nozzleLayout(model).find(entry => entry.nozzle === nozzle)?.id;
}
export function nozzleNamed(model: string, id: number): NozzleName | undefined {
  return nozzleLayout(model).find(entry => entry.id === id)?.nozzle;
}

const PLATE_BY_KEY: Record<string, BuildPlate> = { textured: "textured_pei", hot: "smooth_pei", engineering: "engineering", cool: "cool", supertack: "supertack" };
/** A build plate however a tool or a sliced file spelt it (textured_plate, Textured PEI Plate, High Temp Plate). */
export function buildPlate(value: string | null | undefined): BuildPlate | undefined {
  const text = (value ?? "").trim().toLowerCase();
  return (BUILD_PLATES as readonly string[]).includes(text) ? text as BuildPlate : PLATE_BY_KEY[plateKey(value)];
}

const MATERIAL_BY_TOKEN: Record<string, NozzleMaterial> = { hardenedsteel: "hardened_steel", stainlesssteel: "stainless_steel", brass: "brass", tungstencarbide: "tungsten_carbide" };
const FLOW_BY_TOKEN: Record<string, NozzleFlow> = { standard: "standard", highflow: "high_flow", hybrid: "hybrid", tpuhighflow: "tpu_high_flow", e3dhighflow: "e3d_high_flow", extrahighflow: "extra_high_flow" };
const token = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase().replace(/[\s_-]/g, "") : "";
export const nozzleMaterial = (value: unknown): NozzleMaterial | undefined => MATERIAL_BY_TOKEN[token(value)];
export const nozzleFlow = (value: unknown): NozzleFlow | undefined => FLOW_BY_TOKEN[token(value)];

/** A source's name from the printer's own numbers: AMS unit id and tray id, or an external slot id. */
export function sourceName(model: string, amsId: number | null, trayId: number): string | undefined {
  if (amsId === null) {
    if (nozzleLayout(model).length < 2) return trayId === 254 || trayId === 255 ? "external" : undefined;
    // The printer numbers its external holders by the nozzle each one feeds: 255 feeds nozzle 0, 254 nozzle 1.
    const nozzle = trayId === 255 ? nozzleNamed(model, 0) : trayId === 254 ? nozzleNamed(model, 1) : undefined;
    return nozzle ? `external.${nozzle}` : undefined;
  }
  if (amsId >= 128) return `ams_ht${amsId - 127}`;
  return amsId >= 0 && amsId < 4 && trayId >= 0 && trayId < 4 ? `ams${amsId + 1}.slot${trayId + 1}` : undefined;
}

/**
 * The one nozzle each AMS tray can feed on a two-nozzle printer, as the printer's own nozzle number by tray
 * number. Empty for a one-nozzle printer and for a unit whose report does not say where it is plugged in.
 */
export function trayFeeds(model: string, report: Record<string, any>): Map<number, number> {
  const feeds = new Map<number, number>();
  const layout = nozzleLayout(model);
  if (layout.length < 2) return feeds;
  for (const unit of Array.isArray(report.ams?.ams) ? report.ams.ams : []) {
    const unitId = Number(unit?.id);
    // Bits 8 to 11 of the unit's info word are the nozzle it is plugged into.
    const info = Number.parseInt(String(unit?.info ?? ""), 16);
    if (!Number.isInteger(unitId) || !Number.isFinite(info)) continue;
    const nozzle = (info >> 8) & 0xf;
    if (!layout.some(entry => entry.id === nozzle)) continue;
    if (unitId >= 128) feeds.set(unitId, nozzle);
    else if (unitId >= 0 && unitId < 4) for (let tray = 0; tray < 4; tray += 1) feeds.set(unitId * 4 + tray, nozzle);
  }
  return feeds;
}

/** The tray number the print tools take for a source; undefined for a name that is not a source. */
export function sourceTray(model: string, source: string): number | undefined {
  const ams = /^ams([1-4])\.slot([1-4])$/.exec(source);
  if (ams) return (Number(ams[1]) - 1) * 4 + Number(ams[2]) - 1;
  const ht = /^ams_ht([1-8])$/.exec(source);
  if (ht) return 127 + Number(ht[1]);
  if (source === "external" && nozzleLayout(model).length < 2) return 254;
  const external = /^external\.(left|right)$/.exec(source);
  if (external) {
    const id = nozzleId(model, external[1] as NozzleName);
    return id === 0 ? 255 : id === 1 ? 254 : undefined;
  }
  return undefined;
}

const number = (value: unknown): number | undefined => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};
const words = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;
const identifier = (value: unknown): string | null => { const text = words(value); return text && !/^(?:0+|f+)$/i.test(text) ? text : null; };
export function colour(value: unknown): string | null {
  const hex = typeof value === "string" ? value.replace(/^#/, "").toUpperCase() : "";
  if (!/^[0-9A-F]{6}([0-9A-F]{2})?$/.test(hex)) return null;
  // A fully transparent colour is the printer's way of saying none is set.
  return hex.length === 8 && hex.endsWith("00") ? null : `#${hex.slice(0, 6)}`;
}

const PRINTING = new Set(["RUNNING", "PREPARE", "PAUSE", "SLICING"]);

export interface NozzleReading { id: number; diameter_mm: number; material?: string; flow?: string }

export interface CurrentInputs {
  printer: { name: string; model: string };
  /** The printer's own status report. */
  report: Record<string, any>;
  /** The fitted nozzles as the report gives them; left out when the report could not be read for them. */
  nozzles?: NozzleReading[];
  equipment?: PrinterEquipment;
  /** Library reel IDs for the loaded reels the account recognises, by the reel's tag identity. */
  reelIds?: ReadonlyMap<string, string>;
  /** Library rows, to fill in what the account knows about a recognised reel. */
  library?: Array<Reel & { loaded_in?: string | null }> | null;
  observedAt: string;
}

export function currentSetup(inputs: CurrentInputs): Setup {
  const { printer, report } = inputs;
  const layout = nozzleLayout(printer.model);
  const names = layout.map(entry => entry.nozzle);
  const nozzles: SetupNozzle[] = layout.map(entry => {
    const read = inputs.nozzles?.find(nozzle => nozzle.id === entry.id) ?? (layout.length === 1 ? inputs.nozzles?.[0] : undefined);
    return { nozzle: entry.nozzle, role: entry.role, drive: entry.drive,
      diameter_mm: read && read.diameter_mm > 0 ? read.diameter_mm : "unknown",
      material: nozzleMaterial(read?.material) ?? "unknown", flow: nozzleFlow(read?.flow) ?? "unknown" };
  });

  const printing = PRINTING.has(String(report.gcode_state ?? "").toUpperCase());
  // Which tray each nozzle holds filament from right now: the unit id and tray id packed into one number.
  const feeding = new Set<string>();
  const extruders = Array.isArray(report.device?.extruder?.info) ? report.device.extruder.info : [];
  for (const extruder of extruders) {
    const now = number(extruder?.snow);
    if (now === undefined) continue;
    const unit = (now >> 8) & 0xff, tray = now & 0xff;
    const name = unit === 254 || unit === 255 ? sourceName(printer.model, null, unit) : sourceName(printer.model, unit, tray);
    if (name) feeding.add(name);
  }
  if (!extruders.length) {
    const now = number(report.ams?.tray_now);
    if (now !== undefined && now < 16) { const name = sourceName(printer.model, now >> 2, now & 3); if (name) feeding.add(name); }
    else if (now === 254) feeding.add("external");
  }
  const present = Number.parseInt(String(report.ams?.tray_exist_bits ?? ""), 16);

  const reel = (tray: Record<string, any>): Reel | null => {
    const material = words(tray.tray_type), product = words(tray.tray_sub_brands);
    if (!material && !words(tray.tray_info_idx) && !identifier(tray.tag_uid)) return null;
    const known = inputs.reelIds?.get(String(tray.tray_uuid ?? "").toUpperCase()) ?? null;
    const row = known ? inputs.library?.find(entry => entry.reel_id === known) : undefined;
    const weight = number(tray.tray_weight), percent = number(tray.remain);
    const estimate = weight !== undefined && weight > 0 && percent !== undefined && percent >= 0 && percent <= 100 ? Math.round(weight * percent / 100) : null;
    const code = words(tray.tray_info_idx) ?? row?.product_id ?? null;
    // The printer names a reel only by its material when it has no tag; the maker's product code says which product it is.
    const catalogued = code ? DRYING_CATALOG[code] : undefined;
    return { reel_id: known, material: material ?? row?.material ?? null,
      product: row?.product ?? (catalogued ? `Bambu Lab ${catalogued.brand}` : product ?? material),
      product_id: code,
      colour: colour(tray.tray_color) ?? row?.colour ?? null, remaining_g: row?.remaining_g ?? estimate };
  };

  const sources: SetupSource[] = [];
  for (const unit of Array.isArray(report.ams?.ams) ? report.ams.ams : []) {
    const unitId = number(unit?.id);
    if (unitId === undefined) continue;
    // Bits 8 to 11 of the unit's info word are the nozzle it is plugged into.
    const info = Number.parseInt(String(unit.info ?? ""), 16);
    const fed = Number.isFinite(info) ? nozzleNamed(printer.model, (info >> 8) & 0xf) : undefined;
    const feeds = layout.length === 1 ? names : fed ? [fed] : [];
    const drying = (number(unit.dry_time) ?? 0) > 0;
    for (const [index, tray] of (Array.isArray(unit.tray) ? unit.tray : []).entries()) {
      const trayId = number(tray?.id) ?? index;
      const name = sourceName(printer.model, unitId, trayId);
      if (!name) continue;
      const loaded = reel(tray);
      const bit = unitId >= 128 ? 16 + (unitId - 128) : unitId * 4 + trayId;
      const empty = !loaded && Number.isFinite(present) && bit < 31 && (present & (1 << bit)) === 0;
      sources.push({ source: name, feeds, reel: loaded,
        state: !loaded ? (empty ? "empty" : "unknown") : printing && feeding.has(name) ? "busy" : drying ? "drying" : "ready" });
    }
  }
  const external = Array.isArray(report.vir_slot) ? report.vir_slot : report.vt_tray && typeof report.vt_tray === "object" ? [report.vt_tray] : [];
  const holders = layout.length < 2 ? [{ id: 254, nozzle: names[0] }] : layout.map(entry => ({ id: entry.id === 0 ? 255 : 254, nozzle: entry.nozzle }));
  for (const holder of holders) {
    const name = sourceName(printer.model, null, holder.id)!;
    const tray = external.find((entry: any) => number(entry?.id) === holder.id) ?? (layout.length < 2 ? external[0] : undefined);
    const loaded = tray ? reel(tray) : null;
    // A spool holder has no tag reader and no sensor: without a reel set on the printer, what is on it is not known.
    sources.push({ source: name, feeds: [holder.nozzle], reel: loaded, state: !loaded ? "unknown" : printing && feeding.has(name) ? "busy" : "ready" });
  }
  sources.sort((a, b) => (sourceTray(printer.model, a.source) ?? 0) - (sourceTray(printer.model, b.source) ?? 0));

  return { printer: printer.name, model: modelKey(printer.model), build_plate: buildPlate(inputs.equipment?.installed_plate) ?? "unknown",
    nozzles, sources, observed_at: inputs.observedAt };
}

export function possibleSetup(current: Setup, equipment: PrinterEquipment | undefined, library: Array<Reel & { loaded_in?: string | null }> | null): PossibleSetup {
  const owned = equipment?.hotends_mm.length ? [...new Set(equipment.hotends_mm)].sort((a, b) => a - b) : [...NOZZLE_DIAMETERS_MM];
  const plates = (equipment?.plates ?? []).map(buildPlate).filter((plate): plate is BuildPlate => !!plate);
  const loadedIn = new Map(current.sources.flatMap(source => source.reel?.reel_id ? [[source.reel.reel_id, source.source] as const] : []));
  // A loaded reel reads as the current setup shows it, so the printer's own estimate of what is left is kept.
  const loaded = new Map(current.sources.flatMap(source => source.reel?.reel_id ? [[source.reel.reel_id, source.reel] as const] : []));
  const reels = (library ?? []).map(({ reel_id, material, product, product_id, colour: shade, remaining_g }) => {
    const now = reel_id ? loaded.get(reel_id) : undefined;
    return now ? { ...now, loaded_in: loadedIn.get(now.reel_id!) ?? null }
      : { reel_id, material, product, product_id, colour: shade, remaining_g, loaded_in: null };
  });
  // Loaded reels the library does not know are still there to print with.
  for (const source of current.sources) if (source.reel && !source.reel.reel_id) reels.push({ ...source.reel, loaded_in: source.source });
  return { printer: current.printer, model: current.model,
    build_plates: plates.length ? [...new Set(plates)] : [...BUILD_PLATES],
    nozzles: current.nozzles.map(({ nozzle, role, drive }) => ({ nozzle, role, drive, diameters_mm: owned })),
    sources: current.sources.map(({ source, feeds }) => ({ source, feeds })), reels };
}

/**
 * The setup a job would print with: the current one with only the named things
 * changed. Checks that the result can exist with what the person owns; it does not
 * change the printer, and the queue asks the person for the difference later.
 */
export function targetSetup(current: Setup, possible: PossibleSetup, equipment: PrinterEquipment | undefined, change: SetupChange): { setup: Setup } | { reasons: SetupReason[] } {
  const reasons: SetupReason[] = [];
  const target: Setup = { ...current, nozzles: current.nozzles.map(nozzle => ({ ...nozzle })), sources: current.sources.map(source => ({ ...source, reel: source.reel ? { ...source.reel } : null })) };

  if (change.build_plate !== undefined) {
    if (possible.build_plates.includes(change.build_plate)) target.build_plate = change.build_plate;
    else reasons.push({ field: "build_plate", value: change.build_plate, expected: possible.build_plates,
      message: `${current.printer} has no ${change.build_plate} build plate recorded as owned.` });
  }

  const seen = new Set<string>();
  for (const wanted of change.nozzles ?? []) {
    const nozzle = target.nozzles.find(entry => entry.nozzle === wanted.nozzle);
    if (!nozzle || seen.has(wanted.nozzle)) {
      reasons.push({ field: "nozzles.nozzle", value: wanted.nozzle, expected: target.nozzles.map(entry => entry.nozzle),
        message: nozzle ? `The ${wanted.nozzle} nozzle is changed twice.` : `${current.printer} has no ${wanted.nozzle} nozzle.` });
      continue;
    }
    seen.add(wanted.nozzle);
    if (wanted.diameter_mm !== undefined && wanted.diameter_mm !== nozzle.diameter_mm) {
      nozzle.diameter_mm = wanted.diameter_mm;
      // A different hotend goes on: what it is made of is whatever the change says, and otherwise not known yet.
      nozzle.material = "unknown";
      nozzle.flow = "unknown";
    }
    if (wanted.material !== undefined) nozzle.material = wanted.material;
    if (wanted.flow !== undefined) nozzle.flow = wanted.flow;
  }
  // Each fitted size needs its own hotend: two 0.6 mm nozzles need two 0.6 mm hotends. Nozzles the change leaves
  // alone take theirs first, so a changed nozzle cannot be given the hotend another nozzle is already using.
  const spare = equipment?.hotends_mm.length ? [...equipment.hotends_mm] : null;
  const unchanged = (nozzle: SetupNozzle) => current.nozzles.find(entry => entry.nozzle === nozzle.nozzle)?.diameter_mm === nozzle.diameter_mm;
  for (const nozzle of [...target.nozzles.filter(unchanged), ...target.nozzles.filter(nozzle => !unchanged(nozzle))]) {
    if (nozzle.diameter_mm === "unknown") continue;
    const sizes = possible.nozzles.find(entry => entry.nozzle === nozzle.nozzle)?.diameters_mm ?? [];
    const at = spare ? spare.indexOf(nozzle.diameter_mm) : sizes.indexOf(nozzle.diameter_mm);
    if (at >= 0) { spare?.splice(at, 1); continue; }
    // What is fitted now is never refused, whatever the record says.
    if (unchanged(nozzle)) continue;
    reasons.push({ field: "nozzles.diameter_mm", value: nozzle.diameter_mm, expected: sizes,
      message: `${current.printer} has no ${sizes.includes(nozzle.diameter_mm) ? "spare " : ""}${nozzle.diameter_mm} mm hotend recorded as owned for the ${nozzle.nozzle} nozzle.` });
  }

  const placed = new Set<string>();
  for (const wanted of change.sources ?? []) {
    const source = target.sources.find(entry => entry.source === wanted.source);
    if (!source || placed.has(wanted.source)) {
      reasons.push({ field: "sources.source", value: wanted.source, expected: target.sources.map(entry => entry.source),
        message: source ? `${wanted.source} is changed twice.` : `${current.printer} has no source ${wanted.source}.` });
      continue;
    }
    placed.add(wanted.source);
    if (wanted.reel_id === null) { source.reel = null; source.state = "empty"; continue; }
    const reel = possible.reels.find(entry => entry.reel_id === wanted.reel_id);
    if (!reel) {
      reasons.push({ field: "sources.reel_id", value: wanted.reel_id, expected: "a reel_id from the possible view's reels",
        message: `The filament library has no reel ${wanted.reel_id}.` });
      continue;
    }
    const { loaded_in: _from, ...rest } = reel;
    source.reel = rest;
    source.state = "ready";
  }
  // A reel is in one place. One that the change moved leaves its old source; one asked for twice is refused.
  const moved = new Set((change.sources ?? []).map(entry => entry.source));
  const holders = new Map<string, string>();
  for (const source of target.sources) {
    const id = source.reel?.reel_id;
    if (!id) continue;
    const other = holders.get(id);
    if (other === undefined) { holders.set(id, source.source); continue; }
    const stale = !moved.has(source.source) ? source : !moved.has(other) ? target.sources.find(entry => entry.source === other)! : null;
    if (!stale) {
      reasons.push({ field: "sources.reel_id", value: id, expected: "one source for each reel", message: `Reel ${id} is put on both ${other} and ${source.source}.` });
      continue;
    }
    stale.reel = null;
    stale.state = "empty";
    holders.set(id, stale === source ? other : source.source);
  }
  return reasons.length ? { reasons } : { setup: target };
}
