import fs from "node:fs";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { CAPABILITIES_GUIDANCE, NOZZLE_DIAMETERS, librarySummary, modelCapabilities } from "./capabilities.js";
import type { PrinterRef, QueueDispatcher } from "./dispatcher.js";
import { defaultMaintenance, isDue, maintenanceFor, markMaintenanceDone } from "./equipment.js";
import { buildPlate, nozzleNamed } from "../setup/model.js";
import { fitReasons, plateDifferences, plateNozzles, plateReasons, type FittedNozzle, type PlateInspection, type PlateReason } from "../setup/validate.js";
import { rgb, type LibraryReel, type LoadedTray } from "./setup.js";
import { MAX_JOBS_PER_PRINTER, MAX_QUANTITY, FLAG_OPTIONS, MODE_OPTIONS, PRINT_OPTIONS, PRINT_OPTION_MODES, QueueError, findJob, finishJob, newId, queueFor, resetJob, type QueueFilament, type QueueJob, type PrinterEquipment, type PrintOptions } from "./store.js";

/**
 * The print queue's tools. Adding a job never needs the printer to be set up
 * for it: the sliced plate is checked against the target printer's model and
 * the hardware the person owns, and the queue asks for the rest when the job
 * reaches the front.
 */
export interface QueueToolPorts {
  /** inspect_print_file for the printer's model; throws with the refusal when the file does not pass. */
  inspect(filePath: string, model: string, plateIndex: number): Promise<{
    sha256: string; nozzle_diameters: number[]; materials: string[]; bed_type: string | null; minutes: number | null; grams: number | null;
    /** The physical nozzle each project filament position was sliced for, when the file binds them. */
    filament_nozzles: number[] | null;
    /** The nozzle material and flow variant each nozzle was sliced for, and which physical nozzles the plate uses. */
    nozzle_types?: string[] | null; nozzle_flows?: string[] | null; used_nozzles?: number[] | null;
  }>;
  /** The nozzles the printer reports fitted right now, read fresh; throws when the printer cannot be read. */
  fitted?(printer: PrinterRef): Promise<FittedNozzle[]>;
  /** The plate's filaments in the order print_3mf's ams_slots takes them. */
  filaments(filePath: string, plateIndex: number): Promise<Array<Omit<QueueFilament, "label">>>;
  filamentLabel(filament: Omit<QueueFilament, "label">): string;
  /** A plate from a 3D Studio workspace, copied into this server's storage and checked against the workspace log. */
  studio?(workspace: string, studioPath: string): Promise<{ file_path: string; sha256: string; filename: string }>;
  presetName(model: string): ((nozzle: string) => string) | undefined;
  live(printer: PrinterRef): Promise<{ state: string | null; nozzles: number[] | null; trays: LoadedTray[] }>;
  librarySpools(): Promise<Array<Record<string, any>> | null>;
}

export type { FittedNozzle };
/** Refuses a job sliced for a nozzle material or flow the printer does not have fitted; the same check plate_check reports. */
export function assertNozzlesFit(printerName: string, job: PlateInspection, fitted: FittedNozzle[]): void {
  const [reason] = fitReasons(printerName, job, fitted);
  if (reason) throw new QueueError(reason.message);
}

const BED_TYPES = ["textured_plate", "cool_plate", "engineering_plate", "hot_plate", "supertack_plate"];
const MODE_ARG = (what: string) => ({ type: "string", enum: [...PRINT_OPTION_MODES], description: `${what}: on, off, or auto to let the printer decide.` });
const PRINT_OPTIONS_ARG = { type: "object", additionalProperties: false, description: "How the print is sent, as Bambu Studio's Send dialog offers it. One left out is decided as that dialog would for this printer.", properties: {
  bed_leveling: MODE_ARG("Level the bed before the print"),
  flow_calibration: MODE_ARG("Flow dynamics calibration for the job's filaments before the print"),
  nozzle_offset_calibration: MODE_ARG("Nozzle offset calibration on a two-nozzle printer"),
  vibration_calibration: { type: "boolean", description: "Run vibration calibration before the print." },
  timelapse: { type: "boolean", description: "Record a timelapse." },
} };
const printerArg = { type: "string", description: "The configured printer, by name or serial (see list_configured_printers). May be left out when only one printer is configured." };

export const queueTools: Tool[] = [
  {
    name: "get_print_capabilities",
    description: "What each configured printer can print and what the person owns to print with: build volume, nozzle count and sizes, temperature limits, the hotends, build plates and accessories recorded for it, what is loaded now, due maintenance, and every reel in the Bambu account filament library whether loaded or not. Use it to choose a printer, nozzle, plate and filaments for a slice without needing the printer set up that way yet. Reads the printers and the account; changes nothing.",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      printer: { type: "string", description: "Only this printer, by name or serial. Leave out for every configured printer." },
      include_library: { type: "boolean", description: "Read the account filament library (default true)." },
      include_live: { type: "boolean", description: "Read each printer's current state and loaded filaments (default true)." },
    } },
  },
  {
    name: "printer_equipment",
    description: "Read or record the hardware the person owns for a printer: every hotend by nozzle size (fitted and spare), build plates, and accessories such as plate glue or a TPU feed module. A printer cannot report spares in a drawer, so this is the person's own list. The queue refuses jobs sliced for a nozzle or plate that is not owned and asks for a swap when a job needs a different one fitted. Record only what the person has told you.",
    inputSchema: { type: "object", additionalProperties: false, required: ["action"], properties: {
      printer: printerArg,
      action: { type: "string", enum: ["get", "set"], description: "get reads the record; set replaces the fields given and keeps the rest." },
      hotends_mm: { type: "array", maxItems: 16, items: { type: "number", enum: [...NOZZLE_DIAMETERS] }, description: "Every hotend owned for this printer, one entry each, such as [0.4, 0.4, 0.4, 0.2, 0.6]." },
      installed_hotends_mm: { type: "array", minItems: 1, maxItems: 2, items: { type: "number", enum: [...NOZZLE_DIAMETERS] }, description: "The size fitted on each nozzle now: the right nozzle first, then the left, as seen from the front." },
      plates: { type: "array", maxItems: 8, items: { type: "string", enum: BED_TYPES }, description: "Build plates owned." },
      installed_plate: { type: "string", enum: BED_TYPES, description: "The plate on the printer now." },
      accessories: { type: "array", maxItems: 32, description: "Other owned items the printer does not report.", items: { type: "object", additionalProperties: false, required: ["name"], properties: {
        name: { type: "string", maxLength: 80, description: "What it is, such as Bambu glue stick." },
        installed: { type: "boolean", description: "Whether it is fitted or in use (default false)." },
        note: { type: "string", maxLength: 200, description: "Anything worth knowing about it." },
      } } },
    } },
  },
  {
    name: "printer_maintenance",
    description: "A printer's maintenance schedule. Each task comes due after a number of hours of queue printing or a number of queue prints; due tasks are added to the setup steps the queue sends before the next print until they are marked done. list shows the tasks and how close each is; done resets the named tasks (or every due task); set adds or changes one task; remove deletes one. The default tasks are starting points, not the manufacturer's schedule. Prints started outside the queue are not counted.",
    inputSchema: { type: "object", additionalProperties: false, required: ["action"], properties: {
      printer: printerArg,
      action: { type: "string", enum: ["list", "done", "set", "remove"], description: "What to do." },
      tasks: { type: "array", maxItems: 32, items: { type: "string" }, description: "done: the task ids completed. Leave out to mark every due task done." },
      task: { type: "object", additionalProperties: false, required: ["id"], description: "set or remove: the task.", properties: {
        id: { type: "string", pattern: "^[a-z0-9_]{1,40}$", description: "Short id, such as rails_and_screws." },
        title: { type: "string", maxLength: 200, description: "What to do, as the person will read it." },
        every_hours: { type: ["number", "null"], minimum: 1, maximum: 100000, description: "Due after this many hours of queue printing; null for no hour limit." },
        every_prints: { type: ["integer", "null"], minimum: 1, maximum: 100000, description: "Due after this many queue prints; null for no print limit." },
      } },
    } },
  },
  {
    name: "plate_check",
    description: "Would the queue take this sliced plate for this printer, and what would the person have to change first? Runs the same check queue_add runs, on a plate in a 3D Studio workspace, and queues nothing. The reply says accepted or gives each reason with the field, the value the file was sliced for and the value the printer's setup has. It also lists what the plate was sliced for (nozzles, build plate, filaments) and what differs from the printer now, which the queue would ask the person to change.",
    inputSchema: { type: "object", additionalProperties: false, required: ["studio_workspace", "studio_path"], properties: {
      printer: { type: "string", description: "The printer, by name or serial. May be left out when one printer is configured, or when only one configured printer is the model the plate was sliced for." },
      studio_workspace: { type: "string", maxLength: 48, description: "The 3D Studio workspace the plate is in." },
      studio_path: { type: "string", maxLength: 300, description: "The sliced plate's path in that workspace, like slice/bracket-plate-1.gcode.3mf." },
      plate: { type: "integer", minimum: 1, maximum: 1000, description: "Which plate of the file, counted from 1 (default 1)." },
    } },
  },
  {
    name: "queue_add",
    description: "Add sliced plates to a printer's queue. Each job is one plate of one sliced 3MF, printed quantity times; pass several jobs to queue several plates, from one project or many. Slice first: every job's file is inspected here against the target printer's model and limits, against the hotends and plates recorded as owned, and against the nozzle material and flow variant the printer reports fitted right now, and a file that fails any of these is refused; so is a job whose printer cannot be read. Filaments and the bed do not have to be ready yet. When the job reaches the front, the queue tells the person what to load, fit and clear, waits for them to confirm, checks the printer fresh and starts the print. Adding a job starts nothing.",
    inputSchema: { type: "object", additionalProperties: false, required: ["jobs"], properties: {
      printer: printerArg,
      at_front: { type: "boolean", description: "Put these jobs ahead of the waiting ones (never ahead of one that is printing). Default false: add to the back." },
      jobs: { type: "array", minItems: 1, maxItems: 50, description: "The plates to queue, in the order they should print.", items: { type: "object", additionalProperties: false, properties: {
        studio_workspace: { type: "string", maxLength: 48, description: "The 3D Studio workspace the plate is in (its ID from the Workspace app, like bracket-7k2p)." },
        studio_path: { type: "string", maxLength: 300, description: "The sliced plate's path in that workspace, like slice/bracket-plate-1.gcode.3mf. Print copies it and checks the copy against the SHA-256 the workspace log recorded." },
        file_path: { type: "string", description: "Instead of studio_path: a copy Print already holds, as studio_take_file returned it. Still pass studio_workspace and studio_path so the web app shows the print with its job." },
        plate: { type: "integer", minimum: 1, maximum: 1000, description: "Which plate of the file, counted from 1, as slice_ready_plates and plate_check name it. Default 1." },
        plate_index: { type: "integer", minimum: 0, description: "The old way to name the plate, counted from 0. Use plate instead." },
        quantity: { type: "integer", minimum: 1, maximum: MAX_QUANTITY, description: "How many copies of this plate to print. Default 1." },
        name: { type: "string", maxLength: 120, description: "What the person will see, such as Bracket plate 2." },
        project: { type: "string", maxLength: 120, description: "The project this plate belongs to." },
        print_options: PRINT_OPTIONS_ARG,
        project_path: { type: "string", maxLength: 300, description: "Optional: the unsliced project in the same workspace (like slice/bracket.3mf), kept so the job can be sliced again for another setup." },
      } } },
    } },
  },
  {
    name: "queue_list",
    description: "Show the print queues: for each printer its status (empty, printer_busy when nothing is queued but the printer is running a print started elsewhere, paused, waiting_for_printer, waiting_for_you, starting, printing, needs_attention), every job with its copies, filaments and state, the setup steps the person has been asked to do, and due maintenance. Reads this server's queue only.",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      printer: { type: "string", description: "Only this printer, by name or serial." },
      include_history: { type: "boolean", description: "Also return recently finished and removed jobs." },
    } },
  },
  {
    name: "queue_edit",
    description: "Change one queued job: its quantity (a job whose new quantity is already printed is finished and leaves the queue), its place in the queue, its print options, or the sliced file it prints (a new slice is inspected exactly as queue_add does, for example after slicing again for different filament). remove takes the job out of the queue. A job that is starting or printing can only have its quantity changed. Sends nothing to a printer.",
    inputSchema: { type: "object", additionalProperties: false, required: ["job_id"], properties: {
      job_id: { type: "string", description: "The job, from queue_list." },
      quantity: { type: "integer", minimum: 1, maximum: MAX_QUANTITY, description: "New total number of copies; not below the copies already printed." },
      position: { type: "integer", minimum: 0, description: "New zero-based place in its printer's queue." },
      remove: { type: "boolean", description: "Take the job out of the queue." },
      studio_path: { type: "string", maxLength: 300, description: "A replacement sliced plate in the job's own 3D Studio workspace, like slice/bracket-plate-1-petg.gcode.3mf." },
      plate: { type: "integer", minimum: 1, maximum: 1000, description: "Which plate of the replacement file, counted from 1. Default 1." },
      plate_index: { type: "integer", minimum: 0, description: "The old way to name the plate, counted from 0. Use plate instead." },
      print_options: PRINT_OPTIONS_ARG,
    } },
  },
  {
    name: "queue_confirm_ready",
    description: "Say the printer is prepared for the job at the front of its queue: the bed is clear and the setup steps are done. Only call this when the person has said so; never assume a bed is clear. The queue then reads the printer, matches the job's filaments to what is loaded, and starts the print through the same fresh safety checks as print_3mf. If something is still missing it starts nothing and returns what is left to do. use_loaded lets a loaded filament of the same material stand in for one of another colour or product; ask the person first.",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      printer: printerArg,
      use_loaded: { type: "boolean", description: "Print with what is loaded when it is the same material, even if the colour or product differs. Default false." },
    } },
  },
  {
    name: "queue_control",
    description: "Control a printer's queue without sending anything to the printer. pause stops the queue asking for or starting more prints (a running print carries on); resume continues. skip moves the front job to the back. For a job that needs attention after a failed or uncertain print: retry asks the person to set up again, mark_started says the printer is in fact printing it, mark_printed counts the copy as printed. Check the printer before retry, since a retry prints again.",
    inputSchema: { type: "object", additionalProperties: false, required: ["action"], properties: {
      printer: printerArg,
      action: { type: "string", enum: ["pause", "resume", "skip", "retry", "mark_started", "mark_printed"], description: "What to do." },
    } },
  },
];

/** A setup request belongs to the job in front; a job moved behind another is asked about again when its turn comes. */
function settle(queue: { jobs: QueueJob[] }): void {
  queue.jobs.forEach((job, index) => { if (index > 0 && job.state === "awaiting_setup") resetJob(job); });
}

const QUEUE_TOOL_NAMES = new Set(queueTools.map(tool => tool.name));
export const isQueueTool = (name: string) => QUEUE_TOOL_NAMES.has(name);

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
/** The print_options a call gives, checked; `current` is what the job has now, so naming one option leaves the others. */
const printOptionsOf = (value: unknown, label: string, current?: PrintOptions): PrintOptions | undefined => {
  if (value === undefined) return current;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new QueueError(`${label} is an object of ${PRINT_OPTIONS.join(", ")}.`);
  const options: Record<string, unknown> = { ...current };
  for (const [key, chosen] of Object.entries(value)) {
    if ((MODE_OPTIONS as readonly string[]).includes(key)) {
      if (!(PRINT_OPTION_MODES as readonly unknown[]).includes(chosen)) throw new QueueError(`${label}.${key} is auto, on or off.`);
    } else if ((FLAG_OPTIONS as readonly string[]).includes(key)) {
      if (typeof chosen !== "boolean") throw new QueueError(`${label}.${key} is true or false.`);
    } else throw new QueueError(`${label}.${key} is not a print option; the options are ${PRINT_OPTIONS.join(", ")}.`);
    options[key] = chosen;
  }
  return Object.keys(options).length ? options as PrintOptions : undefined;
};

const ORDER = ["main", "left", "right"];
const integer = (value: unknown, fallback: number, min: number, max: number, label: string): number => {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new QueueError(`${label} must be a whole number from ${min} to ${max}.`);
  return value;
};

/** The zero-based plate a call names: `plate` counts from 1, the older `plate_index` from 0; given both, they must agree. */
const plateIndexOf = (entry: { plate?: unknown; plate_index?: unknown }, label: string): number => {
  const index = integer(entry.plate_index, 0, 0, 999, `${label}plate_index`);
  if (entry.plate === undefined) return index;
  const plate = integer(entry.plate, 1, 1, 1000, `${label}plate`);
  if (entry.plate_index !== undefined && index !== plate - 1) throw new QueueError(`${label}plate ${plate} and ${label}plate_index ${index} name different plates; pass plate only.`);
  return plate - 1;
};

function jobView(job: QueueJob) {
  return {
    id: job.id, name: job.name, project: job.project, plate_index: job.plate_index, state: job.state, detail: job.detail,
    quantity: job.quantity, printed: job.completed, ...(job.print_options ? { print_options: job.print_options } : {}),
    setup: { nozzle_diameters_mm: job.setup.nozzle_diameters, ...(job.setup.nozzles ? { nozzles: job.setup.nozzles } : {}),
      bed_type: job.setup.bed_type, build_plate: buildPlate(job.setup.bed_type) ?? "unknown", materials: job.setup.materials,
      filaments: job.setup.filaments.map(({ label, tray_info_idx, color, position, nozzle }) => ({ position, label, filament_id: tray_info_idx, color,
        ...(nozzle != null ? { nozzle: nozzleNamed(job.setup.model, nozzle) ?? null } : {}) })),
      estimate_minutes: job.setup.estimate.minutes, estimate_grams: job.setup.estimate.grams },
    steps: job.steps.map(step => step.text),
    can_be_resliced: job.project_file !== null, sha256: job.file.sha256, added_at: job.added_at, started_at: job.started_at,
  };
}

/** A 3D Studio workspace ID as the Workspace app makes them, or null. */
export function studioWorkspace(value: unknown): string | null {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,47}$/.test(value) ? value : null;
}

/** A file's path inside a 3D Studio workspace (slice/plate.gcode.3mf), or null. Never used to open a file. */
export function studioPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 300 || value.includes("\\") || value.includes("\0")) return null;
  return value.split("/").some(part => part === "" || part === "." || part === "..") ? null : value;
}

export class QueueTools {
  constructor(private readonly dispatcher: QueueDispatcher | undefined, private readonly ports: QueueToolPorts, private readonly printers: () => PrinterRef[]) {}

  private get queue(): QueueDispatcher {
    if (!this.dispatcher) throw new QueueError("The print queue is not set up on this server. Set BAMBU_QUEUE_DIR to a private directory it can keep its queue in.");
    return this.dispatcher;
  }

  printerFor(wanted: unknown): PrinterRef {
    if (wanted !== undefined && typeof wanted !== "string") throw new QueueError("printer must be a configured printer name or serial.");
    if (this.dispatcher) return this.dispatcher.printer(wanted);
    const printers = this.printers();
    const key = wanted?.trim().toLowerCase();
    const found = key === undefined ? (printers.length === 1 ? printers[0] : undefined) : printers.find(p => p.name.toLowerCase() === key || p.serial.toLowerCase() === key);
    if (!found) throw new QueueError(`Say which printer: ${printers.map(p => p.name).join(", ") || "none are configured"}.`);
    return found;
  }

  async handle(name: string, args: Record<string, any>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    switch (name) {
      case "get_print_capabilities": return this.capabilities(args);
      case "printer_equipment": return this.equipment(args);
      case "printer_maintenance": return this.maintenance(args);
      case "plate_check": return this.plateCheck(args);
      case "queue_add": return this.add(args);
      case "queue_list": return this.list(args);
      case "queue_edit": return this.edit(args);
      case "queue_confirm_ready": return { ...(await this.queue.confirm(text(args.printer), { useLoaded: args.use_loaded === true, signal })) };
      case "queue_control": return this.queue.control(text(args.printer), String(args.action ?? ""));
      default: throw new QueueError(`Unknown queue tool ${name}.`);
    }
  }

  private async capabilities(args: Record<string, any>) {
    const printers = args.printer === undefined ? this.printers() : [this.printerFor(args.printer)];
    const state = this.dispatcher?.store.read();
    const rows = await Promise.all(printers.map(async printer => {
      let live: Record<string, unknown> = { status: "not_requested" };
      if (args.include_live !== false) {
        try {
          const read = await this.ports.live(printer);
          live = { status: "read", state: read.state, fitted_nozzles_mm: read.nozzles,
            loaded: read.trays.filter(tray => tray.loaded).map(tray => ({ slot: tray.slot, where: tray.label, filament_id: tray.tray_info_idx, material: tray.tray_type, color: rgb(tray.tray_color), name: tray.spool_name ?? null })),
            note: "A display report: it can be stale or incomplete and is not a safety check." };
        } catch { live = { status: "unavailable", reason: "The printer could not be read just now." }; }
      }
      const tasks = state?.maintenance[printer.serial];
      return {
        name: printer.name, serial: printer.serial, model: printer.model,
        capabilities: modelCapabilities(printer.model, this.ports.presetName(printer.model)) ?? null,
        owned: state?.equipment[printer.serial] ?? null,
        maintenance_due: tasks?.filter(isDue).map(task => task.title) ?? [],
        queue: this.dispatcher ? this.dispatcher.snapshot(printer, state) : null,
        live,
      };
    }));
    let library: Record<string, unknown> = { status: "not_requested" };
    if (args.include_library !== false) {
      const spools = await this.ports.librarySpools().catch(() => null);
      library = spools ? { status: "available", reels: librarySummary(spools) }
        : { status: "unavailable", reason: "The account filament library could not be read. Check the Bambu account sign-in." };
    }
    return { printers: rows, library, guidance: CAPABILITIES_GUIDANCE + (rows.some(row => row.owned === null) ? " Where owned is null nothing is recorded for that printer: ask the person which hotends and plates they have and record them with printer_equipment." : "") };
  }

  private async equipment(args: Record<string, any>) {
    const printer = this.printerFor(args.printer);
    if (args.action === "get") return { printer: printer.name, owned: this.queue.store.read().equipment[printer.serial] ?? null };
    if (args.action !== "set") throw new QueueError("action must be get or set.");
    const sizes = (value: unknown, label: string): number[] | undefined => {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.some(size => !(NOZZLE_DIAMETERS as readonly number[]).includes(size))) throw new QueueError(`${label} lists nozzle sizes from ${NOZZLE_DIAMETERS.join(", ")}.`);
      return value as number[];
    };
    const plates = (value: unknown, label: string): string[] | undefined => {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.some(plate => !BED_TYPES.includes(plate))) throw new QueueError(`${label} lists plates from ${BED_TYPES.join(", ")}.`);
      return value as string[];
    };
    const owned = await this.queue.store.update(state => {
      const current: PrinterEquipment = state.equipment[printer.serial] ?? { hotends_mm: [], installed_hotends_mm: null, plates: [], installed_plate: null, accessories: [] };
      const hotends = sizes(args.hotends_mm, "hotends_mm"), installed = sizes(args.installed_hotends_mm, "installed_hotends_mm");
      const owns = plates(args.plates, "plates");
      if (hotends) current.hotends_mm = hotends;
      if (installed) current.installed_hotends_mm = installed;
      if (owns) current.plates = owns;
      if (args.installed_plate !== undefined) current.installed_plate = plates([args.installed_plate], "installed_plate")![0];
      if (args.accessories !== undefined) {
        if (!Array.isArray(args.accessories) || args.accessories.some((item: any) => !item || typeof item.name !== "string" || !item.name.trim())) throw new QueueError("accessories is a list of {name, installed, note}.");
        current.accessories = args.accessories.map((item: any) => ({ name: String(item.name).trim().slice(0, 80), installed: item.installed === true, ...(typeof item.note === "string" && item.note.trim() ? { note: item.note.trim().slice(0, 200) } : {}) }));
      }
      if (current.installed_plate && current.plates.length && !current.plates.includes(current.installed_plate)) throw new QueueError("installed_plate must be one of the plates owned.");
      return (state.equipment[printer.serial] = current);
    });
    return { printer: printer.name, owned };
  }

  private async maintenance(args: Record<string, any>) {
    const printer = this.printerFor(args.printer);
    const store = this.queue.store;
    const view = (tasks: ReturnType<typeof defaultMaintenance>) => ({ printer: printer.name, tasks: tasks.map(task => ({ ...task, due: isDue(task) })),
      note: "Hours and prints count queue prints only. The default tasks are starting points; set them to match the printer's own maintenance guide." });
    switch (args.action) {
      case "list": return view(await store.update(state => maintenanceFor(state, printer.serial)));
      case "done": {
        if (args.tasks !== undefined && (!Array.isArray(args.tasks) || args.tasks.some((id: unknown) => typeof id !== "string"))) throw new QueueError("tasks is a list of task ids.");
        const marked = await store.update(state => markMaintenanceDone(state, printer.serial, args.tasks ?? "due"));
        return { ...view(store.read().maintenance[printer.serial]), marked_done: marked };
      }
      case "set":
      case "remove": {
        const id = text(args.task?.id);
        if (!id || !/^[a-z0-9_]{1,40}$/.test(id)) throw new QueueError("task.id is a short id of lower-case letters, digits and underscores.");
        return view(await store.update(state => {
          const tasks = maintenanceFor(state, printer.serial);
          const at = tasks.findIndex(task => task.id === id);
          if (args.action === "remove") {
            if (at < 0) throw new QueueError(`Unknown maintenance task "${id}".`);
            tasks.splice(at, 1);
            return tasks;
          }
          const limit = (value: unknown, previous: number | null) => value === undefined ? previous : value === null ? null : typeof value === "number" && value >= 1 && value <= 100000 ? value : (() => { throw new QueueError("every_hours and every_prints are numbers of at least 1, or null."); })();
          const existing = at >= 0 ? tasks[at] : undefined;
          const title = text(args.task.title) ?? existing?.title;
          if (!title) throw new QueueError("A new task needs a title.");
          const task = { id, title: title.slice(0, 200), every_hours: limit(args.task.every_hours, existing?.every_hours ?? null), every_prints: limit(args.task.every_prints, existing?.every_prints ?? null),
            hours_since: existing?.hours_since ?? 0, prints_since: existing?.prints_since ?? 0, last_done: existing?.last_done ?? null };
          if (task.every_hours === null && task.every_prints === null) throw new QueueError("A task needs every_hours or every_prints.");
          if (existing) tasks[at] = task; else tasks.push(task);
          return tasks;
        }));
      }
      default: throw new QueueError("action must be list, done, set or remove.");
    }
  }

  /** The one check of a sliced plate against a printer: the file's own inspection, then the hardware owned and fitted. */
  private async validate(printer: PrinterRef, source: { file_path: string; filename: string }, plateIndex: number) {
    const reasons: PlateReason[] = [];
    const refuse = (field: string, message: string) => { reasons.push({ field, file: null, setup: null, message }); return { reasons, inspection: undefined, filaments: [], fitted: undefined }; };
    if (!/\.3mf$/i.test(source.filename)) return refuse("file", `${source.filename} is not a sliced 3MF. Queue the sliced .gcode.3mf the slicer exported.`);
    let inspection: Awaited<ReturnType<QueueToolPorts["inspect"]>>;
    try { inspection = await this.ports.inspect(source.file_path, printer.model, plateIndex); }
    catch (error) { return refuse("file", error instanceof Error ? error.message : "inspection failed"); }
    const filaments = await this.ports.filaments(source.file_path, plateIndex);
    if (!filaments.length) return refuse("file", `${source.filename} plate ${plateIndex} declares no filaments.`);
    let fitted: FittedNozzle[] | undefined;
    if (this.ports.fitted) {
      try { fitted = await this.ports.fitted(printer); }
      catch {
        // A file that names its nozzle material or flow cannot be accepted without reading what is fitted.
        if (inspection.nozzle_types?.length || inspection.nozzle_flows?.length) {
          reasons.push({ field: "printer", file: null, setup: null, message: `${printer.name} could not be read, so the job could not be checked against its fitted nozzles. Add it again when the printer is on and connected.` });
        }
      }
    }
    reasons.unshift(...plateReasons(printer.name, printer.model, inspection, { equipment: this.dispatcher?.store.read().equipment[printer.serial], fitted }));
    if (!/^[0-9a-f]{64}$/i.test(inspection.sha256)) reasons.push({ field: "file", file: null, setup: null, message: `${source.filename} plate ${plateIndex} was inspected without a SHA-256, so its copy could not be checked.` });
    return { reasons, inspection, filaments, fitted };
  }

  /** Inspects one sliced plate for a printer and returns the job's file and setup; throws when it does not pass. */
  private async check(printer: PrinterRef, source: { file_path: string; filename: string }, plateIndex: number) {
    const { reasons, inspection, filaments } = await this.validate(printer, source, plateIndex);
    if (reasons.length || !inspection) throw new QueueError(reasons[0]?.message ?? "inspection failed");
    return {
      sha256: inspection.sha256,
      setup: { model: printer.model, nozzle_diameters: inspection.nozzle_diameters, nozzles: plateNozzles(printer.model, inspection),
        bed_type: inspection.bed_type, materials: inspection.materials,
        filaments: filaments.map(filament => {
          const nozzle = inspection.filament_nozzles?.[filament.position];
          return { ...filament, label: this.ports.filamentLabel(filament), nozzle: nozzle === 0 || nozzle === 1 ? nozzle : null };
        }),
        estimate: { minutes: inspection.minutes, grams: inspection.grams } },
    };
  }

  private async plateCheck(args: Record<string, any>) {
    const plate = integer(args.plate, 1, 1, 1000, "plate");
    const source = await this.fromStudio(args.studio_workspace, args.studio_path, "plate_check");
    // With no printer named and several configured, the plate says which: the one printer whose model it was sliced for.
    let printer: PrinterRef | undefined, checked: Awaited<ReturnType<QueueTools["validate"]>> | undefined;
    const printers = this.printers();
    if (args.printer === undefined && printers.length > 1) {
      const fits: Array<[PrinterRef, Awaited<ReturnType<QueueTools["validate"]>>]> = [];
      for (const candidate of printers) {
        const result = await this.validate(candidate, source, plate - 1);
        if (result.inspection) fits.push([candidate, result]);
      }
      if (fits.length === 1) [[printer, checked]] = fits;
    }
    printer ??= this.printerFor(args.printer);
    const { reasons, inspection, filaments, fitted } = checked ?? await this.validate(printer, source, plate - 1);
    const equipment = this.dispatcher?.store.read().equipment[printer.serial];
    const side = (id: number | null | undefined) => id == null ? null : nozzleNamed(printer.model, id) ?? null;
    return {
      printer: printer.name, studio_workspace: studioWorkspace(args.studio_workspace), studio_path: studioPath(args.studio_path), plate,
      accepted: reasons.length === 0, reasons,
      ...(inspection ? {
        sliced_for: {
          build_plate: buildPlate(inspection.bed_type) ?? "unknown",
          // Left before right, as a setup lists them.
          nozzles: plateNozzles(printer.model, inspection).sort((a, b) => ORDER.indexOf(a.nozzle) - ORDER.indexOf(b.nozzle)),
          filaments: filaments.map(filament => ({ filament: filament.position + 1, material: filament.type, colour: filament.color ? `#${filament.color}` : null,
            name: this.ports.filamentLabel(filament), nozzle: side(inspection.filament_nozzles?.[filament.position]) })),
          estimate: { minutes: inspection.minutes, grams: inspection.grams },
        },
        differs_from_now: plateDifferences(printer.model, inspection, { fitted, build_plate: buildPlate(equipment?.installed_plate) ?? "unknown" }),
      } : {}),
      note: "Nothing was queued. Filaments that are not loaded are not a refusal: the queue asks the person to load them when the job reaches the front.",
    };
  }

  /** A plate copied out of a 3D Studio workspace into Print's own storage, checked against the workspace log. */
  private async fromStudio(workspace: unknown, rel: unknown, label: string): Promise<{ file_path: string; filename: string }> {
    const id = studioWorkspace(workspace), at = studioPath(rel);
    if (!id || !at) throw new QueueError(`${label} needs studio_workspace and a path inside it.`);
    if (!this.ports.studio) throw new QueueError("This Print app has no 3D Studio workspaces set up.");
    const copy = await this.ports.studio(id, at);
    return { file_path: copy.file_path, filename: copy.filename };
  }

  private async add(args: Record<string, any>) {
    const printer = this.printerFor(args.printer);
    const store = this.queue.store;
    if (!Array.isArray(args.jobs) || args.jobs.length < 1 || args.jobs.length > 50) throw new QueueError("jobs is a list of 1 to 50 plates to queue.");
    if (queueFor(store.read(), printer.serial).jobs.length + args.jobs.length > MAX_JOBS_PER_PRINTER) throw new QueueError(`${printer.name}'s queue holds at most ${MAX_JOBS_PER_PRINTER} jobs.`);
    // Every plate is checked before any is queued, so a batch is added whole or not at all.
    const prepared: QueueJob[] = [];
    const allocated: string[] = [];
    try {
      for (const [index, entry] of args.jobs.entries()) {
        if (!entry || typeof entry !== "object") throw new QueueError("Each job is an object.");
        const label = `jobs[${index}]`;
        let source: { file_path: string; filename: string };
        const file = text(entry.file_path);
        if (file) {
          if (file.includes("\0") || !fs.existsSync(file)) throw new QueueError(`${label}.file_path is not a file Print holds; take it with studio_take_file, or pass studio_path instead.`);
          source = { file_path: file, filename: file.split(/[\\/]/).pop() ?? "plate.gcode.3mf" };
        } else source = await this.fromStudio(entry.studio_workspace, entry.studio_path, label);
        const plateIndex = plateIndexOf(entry, `${label}.`);
        const quantity = integer(entry.quantity, 1, 1, MAX_QUANTITY, `${label}.quantity`);
        const printOptions = printOptionsOf(entry.print_options, `${label}.print_options`);
        let checked;
        try { checked = await this.check(printer, source, plateIndex); }
        catch (error) { throw new QueueError(`${label} (${source.filename}, plate ${plateIndex}) was refused for ${printer.name}: ${error instanceof Error ? error.message : "inspection failed"}`); }
        const id = newId();
        allocated.push(id); // before any copy, so a failed copy's files are removed with the rest
        const project = text(entry.project_path) ? await this.fromStudio(entry.studio_workspace, entry.project_path, `${label}.project_path`) : undefined;
        const job: QueueJob = {
          id, name: text(entry.name)?.slice(0, 120) ?? source.filename.replace(/(\.gcode)?\.3mf$/i, ""), project: text(entry.project)?.slice(0, 120) ?? null,
          workspace: studioWorkspace(entry.studio_workspace),
          workspace_path: studioWorkspace(entry.studio_workspace) ? studioPath(entry.studio_path) : null,
          plate_index: plateIndex, quantity, completed: 0, ...(printOptions ? { print_options: printOptions } : {}),
          file: store.keepFile(id, source.file_path, source.filename, checked.sha256),
          project_file: project ? store.keepFile(id, project.file_path, project.filename, null) : null,
          setup: checked.setup, state: "queued", detail: null, steps: [], setup_token: null, saw_running: false,
          added_at: new Date().toISOString(), notified_at: null, started_at: null,
        };
        prepared.push(job);
      }
      await store.update(state => {
        const queue = queueFor(state, printer.serial);
        if (args.at_front === true) {
          const busy = queue.jobs[0] && ["starting", "printing"].includes(queue.jobs[0].state) ? 1 : 0;
          queue.jobs.splice(busy, 0, ...prepared);
          settle(queue);
        } else queue.jobs.push(...prepared);
      });
    } catch (error) {
      for (const id of allocated) store.dropFiles(id);
      throw error;
    }
    void this.queue.tick();
    return { printer: printer.name, added: prepared.map(jobView), queue: this.queue.snapshot(printer),
      note: "Queued, not started. The queue asks the person to prepare the printer when each job reaches the front." };
  }

  private list(args: Record<string, any>) {
    const state = this.queue.store.read();
    const printers = args.printer === undefined ? this.printers() : [this.printerFor(args.printer)];
    return {
      queues: printers.map(printer => ({ ...this.queue.snapshot(printer, state), job_list: (state.printers[printer.serial]?.jobs ?? []).map(jobView) })),
      ...(args.include_history === true ? { history: state.history.filter(entry => printers.some(printer => printer.serial === entry.printer_serial)) } : {}),
    };
  }

  private async edit(args: Record<string, any>) {
    const store = this.queue.store;
    const jobId = text(args.job_id);
    const located = jobId ? findJob(store.read(), jobId) : undefined;
    if (!located) throw new QueueError("No queued job has that job_id. See queue_list.");
    const printer = this.printerFor(located.serial);
    const active = ["starting", "printing"].includes(located.job.state);
    const replacement = text(args.studio_path) ? await this.fromStudio(located.job.workspace, args.studio_path, "studio_path") : undefined;
    if (active && (args.remove === true || args.position !== undefined || replacement || args.print_options !== undefined)) throw new QueueError(`${located.job.name} is ${located.job.state}; only its quantity can change now. Cancel the print on the printer first if it must stop.`);
    printOptionsOf(args.print_options, "print_options");
    let checked: Awaited<ReturnType<QueueTools["check"]>> | undefined;
    const plateIndex = plateIndexOf(args, "");
    if (replacement) checked = await this.check(printer, replacement, plateIndex);
    const kept = replacement && checked ? store.keepFile(located.job.id, replacement.file_path, `r${newId(2)}-${replacement.filename}`, checked.sha256) : undefined;
    let removed = false, finished = false;
    const view = await store.update(state => {
      const found = findJob(state, located.job.id);
      if (!found) throw new QueueError("That job is no longer queued.");
      const { job, queue } = found;
      if (["starting", "printing"].includes(job.state) && (args.remove === true || args.position !== undefined || kept || args.print_options !== undefined)) throw new QueueError(`${job.name} has started; only its quantity can change now.`);
      if (args.remove === true) { finishJob(state, found.serial, job, "removed"); removed = true; return jobView(job); }
      if (args.quantity !== undefined) {
        const quantity = integer(args.quantity, job.quantity, 1, MAX_QUANTITY, "quantity");
        if (quantity < job.completed + (job.state === "printing" || job.state === "starting" ? 1 : 0)) throw new QueueError(`${job.completed} of ${job.name} are already printed or printing; quantity cannot go below that.`);
        job.quantity = quantity;
        // Every copy now wanted is already printed: the job is done, not waiting for another print.
        if (quantity <= job.completed && job.state !== "printing" && job.state !== "starting") {
          finishJob(state, found.serial, job, "printed"); removed = true; finished = true;
          return jobView(job);
        }
      }
      if (args.print_options !== undefined) {
        const options = printOptionsOf(args.print_options, "print_options", job.print_options);
        if (options) job.print_options = options; else delete job.print_options;
      }
      if (kept && checked) {
        job.file = kept; job.plate_index = plateIndex; job.setup = checked.setup; job.workspace_path = studioPath(args.studio_path);
        resetJob(job);
      }
      if (args.position !== undefined) {
        const floor = queue.jobs[0] && ["starting", "printing"].includes(queue.jobs[0].state) ? 1 : 0;
        const position = Math.max(floor, Math.min(integer(args.position, 0, 0, MAX_JOBS_PER_PRINTER, "position"), queue.jobs.length - 1));
        queue.jobs.splice(found.index, 1);
        queue.jobs.splice(position, 0, job);
        settle(queue);
      }
      return jobView(job);
    });
    if (removed) store.dropFiles(located.job.id);
    void this.queue.tick();
    return { printer: printer.name, ...(finished ? { finished: view } : removed ? { removed: view } : { job: view }), queue: this.queue.snapshot(printer) };
  }
}

/** The library rows the setup planner reads. */
export function libraryReels(spools: Array<Record<string, any>> | null): LibraryReel[] | null {
  return spools ? (librarySummary(spools) as unknown as LibraryReel[]) : null;
}
