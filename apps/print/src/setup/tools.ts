import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { PrinterEquipment } from "../queue/store.js";
import { BUILD_PLATES, NOZZLE_DIAMETERS_MM, NOZZLE_FLOWS, NOZZLE_MATERIALS, colour, currentSetup, possibleSetup, targetSetup,
  type BuildPlate, type NozzleFlow, type NozzleMaterial, type NozzleName, type NozzleReading, type Reel, type SetupChange } from "./model.js";

export class SetupError extends Error {}

export interface SetupPorts {
  printer(wanted: unknown): { name: string; serial: string; model: string };
  /** The printer's status report, read now; throws when the printer cannot be read. */
  report(printer: { serial: string }): Promise<Record<string, any>>;
  nozzles(report: Record<string, any>): NozzleReading[] | undefined;
  equipment(printer: { serial: string }): PrinterEquipment | undefined;
  /** The account filament library as it reports reels, or null when it cannot be read. */
  library(): Promise<Array<Record<string, any>> | null>;
  /** Library reel IDs for reels the printer reports loaded, keyed by each reel's tag identity. */
  reelIds(spools: Array<Record<string, any>>, tagIds: string[]): Map<string, string>;
}

export const setupTools: Tool[] = [{
  name: "printer_setup",
  description: "A printer's setup: its nozzles (left or right as seen from the front, with size, material and flow), its build plate, and every place filament can come from (source) with the nozzles it feeds and the reel on it. view current is the printer as it is now. view possible is everything the person owns that it could be given: build plates, hotend sizes for each nozzle, sources, and every reel in the filament library. Pass change to plan a setup the printer is not in yet (another hotend size, another build plate, a library reel on a source): the reply is the whole planned setup, to slice for and queue, or the reasons it cannot exist. A value given as unknown is one the printer does not report. Reads only; nothing on the printer changes, and the queue asks the person for the difference when the job reaches the front.",
  inputSchema: { type: "object", additionalProperties: false, properties: {
    printer: { type: "string", description: "The printer, by name. May be left out when there is only one." },
    view: { type: "string", enum: ["current", "possible"], description: "current (default): the setup now. possible: what it could be given. Not used with change." },
    change: { type: "object", additionalProperties: false, description: "Only what should differ from the current setup.", properties: {
      build_plate: { type: "string", enum: [...BUILD_PLATES], description: "The build plate to fit." },
      nozzles: { type: "array", maxItems: 2, description: "Nozzles to fit differently.", items: { type: "object", additionalProperties: false, required: ["nozzle"], properties: {
        nozzle: { type: "string", enum: ["left", "right", "main"], description: "Which nozzle: left or right as seen from the front, or main on a one-nozzle printer." },
        diameter_mm: { type: "number", enum: [...NOZZLE_DIAMETERS_MM], description: "The nozzle size to fit." },
        material: { type: "string", enum: [...NOZZLE_MATERIALS], description: "What the nozzle to fit is made of." },
        flow: { type: "string", enum: [...NOZZLE_FLOWS], description: "The flow type of the nozzle to fit." },
      } } },
      sources: { type: "array", maxItems: 32, description: "Reels to load. A reel named here that is on another source now is moved.", items: { type: "object", additionalProperties: false, required: ["source", "reel_id"], properties: {
        source: { type: "string", maxLength: 24, description: "Where the reel goes, as the setup names it, such as ams1.slot4, ams_ht1 or external.left." },
        reel_id: { type: ["string", "null"], maxLength: 80, description: "The reel from the possible view's reels, or null to leave the source empty." },
      } } },
    } },
  } },
}];

export const isSetupTool = (name: string) => name === "printer_setup";

const oneOf = <T extends string | number>(value: unknown, allowed: readonly T[], field: string): T => {
  if (!allowed.includes(value as T)) throw new SetupError(`${field} must be one of ${allowed.join(", ")}.`);
  return value as T;
};

function readChange(value: unknown): SetupChange {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SetupError("change must be an object.");
  const input = value as Record<string, any>;
  const change: SetupChange = {};
  if (input.build_plate !== undefined) change.build_plate = oneOf<BuildPlate>(input.build_plate, BUILD_PLATES, "change.build_plate");
  if (input.nozzles !== undefined) {
    if (!Array.isArray(input.nozzles)) throw new SetupError("change.nozzles must be a list.");
    change.nozzles = input.nozzles.map((entry: any) => ({
      nozzle: oneOf<NozzleName>(entry?.nozzle, ["left", "right", "main"], "change.nozzles.nozzle"),
      ...(entry.diameter_mm !== undefined ? { diameter_mm: oneOf<number>(entry.diameter_mm, NOZZLE_DIAMETERS_MM, "change.nozzles.diameter_mm") } : {}),
      ...(entry.material !== undefined ? { material: oneOf<NozzleMaterial>(entry.material, NOZZLE_MATERIALS, "change.nozzles.material") } : {}),
      ...(entry.flow !== undefined ? { flow: oneOf<NozzleFlow>(entry.flow, NOZZLE_FLOWS, "change.nozzles.flow") } : {}),
    }));
  }
  if (input.sources !== undefined) {
    if (!Array.isArray(input.sources)) throw new SetupError("change.sources must be a list.");
    change.sources = input.sources.map((entry: any) => {
      if (typeof entry?.source !== "string" || !(entry.reel_id === null || (typeof entry.reel_id === "string" && entry.reel_id.trim()))) {
        throw new SetupError("Each change.sources entry needs a source and a reel_id (or null to empty it).");
      }
      return { source: entry.source.trim(), reel_id: entry.reel_id === null ? null : entry.reel_id.trim() };
    });
  }
  return change;
}

/** A filament library row as a reel. */
export function libraryReel(spool: Record<string, any>): Reel {
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;
  const name = text(spool.name), brand = text(spool.brand);
  // Only what is left counts: a reel's full weight when new says nothing about what remains.
  const grams = spool.quantities?.printer?.remaining_weight_g;
  return { reel_id: text(spool.id), material: text(spool.material),
    product: name && brand && !name.toLowerCase().startsWith(brand.toLowerCase()) ? `${brand} ${name}` : name ?? brand,
    product_id: text(spool.filament_id),
    colour: colour(spool.color), remaining_g: typeof grams === "number" && Number.isFinite(grams) ? Math.round(grams) : null };
}

export async function handlePrinterSetup(args: Record<string, any>, ports: SetupPorts, now: () => Date = () => new Date()): Promise<Record<string, unknown>> {
  const printer = ports.printer(args.printer);
  const view = args.view === undefined ? "current" : oneOf(args.view, ["current", "possible"] as const, "view");
  const change = args.change === undefined ? undefined : readChange(args.change);
  if (change && args.view !== undefined) throw new SetupError("Pass view or change, not both: a change always answers with the planned setup.");
  let report: Record<string, any>;
  try { report = await ports.report(printer); }
  catch { throw new SetupError(`${printer.name} could not be read just now, so its setup is not known. Try again shortly.`); }
  const spools = await ports.library().catch(() => null);
  const tagIds = [...(Array.isArray(report.ams?.ams) ? report.ams.ams.flatMap((unit: any) => Array.isArray(unit?.tray) ? unit.tray : []) : []),
    ...(Array.isArray(report.vir_slot) ? report.vir_slot : [])].map((tray: any) => String(tray?.tray_uuid ?? "")).filter(Boolean);
  const library = spools ? spools.map(libraryReel) : null;
  const equipment = ports.equipment(printer);
  const current = currentSetup({ printer, report, nozzles: ports.nozzles(report), equipment, library,
    reelIds: spools ? ports.reelIds(spools, tagIds) : undefined, observedAt: now().toISOString() });
  const notes = library ? {} : { note: "The filament library could not be read just now, so only loaded reels are listed." };
  if (!change && view === "current") return { setup: current };
  const possible = possibleSetup(current, equipment, library);
  if (!change) return { possible, ...notes };
  const planned = targetSetup(current, possible, equipment, change);
  return "setup" in planned ? { possible_setup: true, setup: planned.setup } : { possible_setup: false, reasons: planned.reasons, ...notes };
}
