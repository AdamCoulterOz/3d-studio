/**
 * The one check that answers "would the queue take this sliced plate for this
 * printer?". queue_add and plate_check both run it, so they cannot disagree.
 * Every finding names the field, the value in the file and the value the setup
 * has, in the setup's own names. Pure.
 */
import { ownedReasons } from "../queue/equipment.js";
import type { PrinterEquipment } from "../queue/store.js";
import { buildPlate, nozzleFlow, nozzleLayout, nozzleMaterial, nozzleNamed, type BuildPlate, type NozzleName } from "./model.js";

/** What a sliced plate was sliced for, as the file's inspection gives it. */
export interface PlateInspection {
  nozzle_diameters: number[];
  bed_type: string | null;
  nozzle_types?: string[] | null;
  nozzle_flows?: string[] | null;
  /** The printer's numbers for the nozzles the plate uses, in the order of nozzle_diameters. */
  used_nozzles?: number[] | null;
  /** The printer's nozzle number for each filament position, when the file binds them. */
  filament_nozzles?: number[] | null;
}
export interface FittedNozzle { index: number; diameter: number; type?: string; flow?: string }

export interface PlateReason {
  field: string;
  /** The value the file was sliced for. */
  file: unknown;
  /** The value the printer's setup has, or the values it could have. */
  setup: unknown;
  message: string;
}

const WORDS: Record<string, string> = { stainless_steel: "stainless steel", hardened_steel: "hardened steel", tungsten_carbide: "tungsten carbide", brass: "brass",
  standard: "standard flow", high_flow: "high flow", hybrid: "hybrid flow", tpu_high_flow: "TPU high flow", e3d_high_flow: "E3D high flow", extra_high_flow: "extra high flow" };
const word = (value: string | undefined) => value ? WORDS[value] ?? value : "unknown";

/**
 * The nozzles a plate is checked on. When the inspection names the nozzles the plate prints with
 * (printedNozzleIndices, with every nozzle listed in the printer's order), only those count: a nozzle
 * the plate never prints with may hold any hotend. Otherwise every nozzle the file lists counts.
 */
export function printedNozzles(inspection: Record<string, any>): { nozzle_diameters: number[]; nozzle_types: string[] | null; nozzle_flows: string[] | null; used_nozzles: number[] | null } {
  const diameters = Array.isArray(inspection.nozzleDiameters) ? inspection.nozzleDiameters.map(Number) : [];
  const types = Array.isArray(inspection.nozzleTypes) ? inspection.nozzleTypes.map(String) : null;
  const flows = Array.isArray(inspection.nozzleFlows) ? inspection.nozzleFlows.map(String) : null;
  const printed = Array.isArray(inspection.printedNozzleIndices) ? inspection.printedNozzleIndices.map(Number) : null;
  const whole = (values: unknown[] | null) => values === null || values.length === diameters.length;
  if (printed?.length && new Set(printed).size === printed.length && printed.every(id => Number.isInteger(id) && id >= 0 && id < diameters.length) && whole(types) && whole(flows)) {
    const pick = <T>(values: T[] | null) => values === null ? null : printed.map(id => values[id]);
    return { nozzle_diameters: pick(diameters)!, nozzle_types: pick(types), nozzle_flows: pick(flows), used_nozzles: printed };
  }
  return { nozzle_diameters: diameters, nozzle_types: types, nozzle_flows: flows,
    used_nozzles: Array.isArray(inspection.usedNozzleIndices) ? inspection.usedNozzleIndices.map(Number) : null };
}

/** The nozzles a plate declares, by the printer's own numbers, with the size, material and flow the file wants there. */
function declaredNozzles(plate: PlateInspection, nozzleCount: number): Array<{ id: number; diameter_mm: number; material?: string; flow?: string }> {
  // One declared nozzle on a two-nozzle printer stands for both, as the printer's own check takes it.
  const broadcast = !plate.used_nozzles && plate.nozzle_diameters.length === 1 && nozzleCount > 1;
  const ids = plate.used_nozzles ?? (broadcast ? Array.from({ length: nozzleCount }, (_, id) => id) : plate.nozzle_diameters.map((_, id) => id));
  return ids.flatMap((id, position) => {
    const at = broadcast ? 0 : position;
    const diameter = plate.nozzle_diameters[at];
    if (diameter === undefined) return [];
    const material = plate.nozzle_types?.[at], flow = plate.nozzle_flows?.[at];
    return [{ id, diameter_mm: diameter,
      ...(material != null ? { material: nozzleMaterial(material) ?? String(material) } : {}), ...(flow != null ? { flow: nozzleFlow(flow) ?? String(flow) } : {}) }];
  });
}

/** The same, named as a setup names nozzles: left or right as seen from the front. */
export function plateNozzles(model: string, plate: PlateInspection): Array<{ nozzle: NozzleName; diameter_mm: number; material?: string; flow?: string }> {
  return declaredNozzles(plate, nozzleLayout(model).length).flatMap(({ id, ...rest }) => {
    const nozzle = nozzleNamed(model, id);
    return nozzle ? [{ nozzle, ...rest }] : [];
  });
}

/**
 * A plate sliced for a nozzle material or flow the printer does not have fitted. A nozzle of another size is
 * left to the hotend swap: what the swapped-in hotend is made of is only known once it is fitted.
 */
export function fitReasons(printerName: string, plate: PlateInspection, fitted: FittedNozzle[]): PlateReason[] {
  const reasons: PlateReason[] = [];
  for (const wanted of declaredNozzles(plate, fitted.length)) {
    const nozzle = fitted.find(entry => entry.index === wanted.id);
    if (!nozzle || Math.abs(nozzle.diameter - wanted.diameter_mm) > 0.0001) continue;
    const side = fitted.length < 2 ? "nozzle" : wanted.id === 0 ? "right nozzle" : wanted.id === 1 ? "left nozzle" : `nozzle ${wanted.id}`;
    const has = { material: nozzleMaterial(nozzle.type), flow: nozzleFlow(nozzle.flow) };
    for (const what of ["material", "flow"] as const) {
      const want = wanted[what];
      if (want === undefined || want === has[what]) continue;
      reasons.push({ field: `nozzles.${what}`, file: want, setup: has[what] ?? "unknown", message: what === "material"
        ? `It was sliced for a ${word(want)} ${wanted.diameter_mm} mm nozzle, but ${printerName}'s ${side} reports ${word(has.material)}. Slice it for the nozzle that is fitted, or fit and refresh the right one first.`
        : `It was sliced for a ${word(want)} nozzle, but ${printerName}'s ${side} reports ${word(has.flow)}. Slice it for the nozzle that is fitted, or fit and refresh the right one first.` });
      break;
    }
  }
  return reasons;
}

/** A filament bound to a nozzle that nothing on the printer can feed. */
export function feedReasons(printerName: string, model: string, plate: PlateInspection, sources: Array<{ source: string; feeds: NozzleName[] }>): PlateReason[] {
  const reasons: PlateReason[] = [];
  for (const id of new Set(plate.filament_nozzles ?? [])) {
    const nozzle = nozzleNamed(model, id);
    if (!nozzle || sources.some(source => source.feeds.includes(nozzle))) continue;
    reasons.push({ field: "sources.feeds", file: nozzle, setup: [...new Set(sources.flatMap(source => source.feeds))],
      message: `It prints a filament from the ${nozzle} nozzle, but nothing on ${printerName} feeds that nozzle.` });
  }
  return reasons;
}

export function plateReasons(printerName: string, model: string, plate: PlateInspection,
  against: { equipment?: PrinterEquipment; fitted?: FittedNozzle[]; sources?: Array<{ source: string; feeds: NozzleName[] }> }): PlateReason[] {
  return [
    ...ownedReasons(against.equipment, printerName, plate.nozzle_diameters, plate.bed_type),
    ...(against.fitted ? fitReasons(printerName, plate, against.fitted) : []),
    ...(against.sources ? feedReasons(printerName, model, plate, against.sources) : []),
  ];
}

/** What the person would have to change on the printer before this plate prints. Not a refusal. */
export interface PlateDifference { field: string; nozzle?: NozzleName; current: unknown; needed: unknown }
export function plateDifferences(model: string, plate: PlateInspection, now: { fitted?: FittedNozzle[]; build_plate?: BuildPlate | "unknown" }): PlateDifference[] {
  const differences: PlateDifference[] = [];
  for (const wanted of declaredNozzles(plate, now.fitted?.length ?? nozzleLayout(model).length)) {
    const nozzle = now.fitted?.find(entry => entry.index === wanted.id), name = nozzleNamed(model, wanted.id);
    if (nozzle && name && Math.abs(nozzle.diameter - wanted.diameter_mm) > 0.0001) {
      differences.push({ field: "nozzles.diameter_mm", nozzle: name, current: nozzle.diameter, needed: wanted.diameter_mm });
    }
  }
  const plateWanted = buildPlate(plate.bed_type);
  if (plateWanted && now.build_plate && now.build_plate !== "unknown" && now.build_plate !== plateWanted) {
    differences.push({ field: "build_plate", current: now.build_plate, needed: plateWanted });
  }
  return differences;
}
