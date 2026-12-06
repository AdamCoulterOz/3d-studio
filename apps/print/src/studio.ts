/**
 * The studio's extension of the printer engine: the per-printer print queue, AMS
 * drying and the Home Assistant link. It reaches the printers only through the
 * engine's public methods, so a queued print passes the same inspection and fresh
 * printer checks as print_3mf called by a person.
 */
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { BAMBU_MODEL_PRESETS, colourNames, type BambuPrinterMCPServer, type ServerExtension } from "bambu-printer-mcp/dist/index.js";
import { analyze3MFAmsRequirements } from "bambu-printer-mcp/dist/3mf_parser.js";
import { spoolName } from "bambu-printer-mcp/dist/counterpart/filaments.js";
import { reportedNozzles } from "bambu-printer-mcp/dist/safety/printer-state.js";
import { accountManager } from "bambu-printer-mcp/dist/signing-transport.js";
import { QueueDispatcher, type PrinterRef, type PrintResult } from "./queue/dispatcher.js";
import { bedTypeArgument } from "./queue/equipment.js";
import { HomeAssistantLink, TASK_CHECK_EVENT, homeAssistantConfig } from "./queue/home-assistant.js";
import { QueueShare } from "./queue/share.js";
import { rgb as queueRgb, type LoadedTray } from "./queue/setup.js";
import { QueueError, QueueStore, newId as newQueueId, printArguments, type PrintOptions } from "./queue/store.js";
import { QueueTools, isQueueTool, libraryReels, queueTools } from "./queue/tools.js";
import { DryingController } from "./drying/controller.js";
import { readPrinter } from "./drying/reading.js";
import { DryingError, DryingStore } from "./drying/store.js";
import { DRYING_COMMAND_EVENT, DRYING_EVENT, dryingTools, handleDryingTool, isDryingTool } from "./drying/tools.js";
import { trayFeeds } from "./setup/model.js";
import { SetupError, handlePrinterSetup, isSetupTool, setupTools } from "./setup/tools.js";
import { matchFilamentLibrary } from "bambu-printer-mcp/dist/filament-library.js";
import { STUDIO_ANNOTATIONS } from "./annotations.js";
import { createPrintWeb, readLive, type WebPrinter } from "./web.js";
import { WorkspaceStore } from "@studio/workspace-store";
import { StudioFileError, StudioFiles, studioFileTools } from "./studio-files.js";

type Env = Record<string, string | undefined>;

export class Studio implements ServerExtension {
  readonly usesPrinters = true;
  private engine?: BambuPrinterMCPServer;
  private queue?: QueueDispatcher;
  private drying?: DryingController;
  private link?: HomeAssistantLink;
  private queueTools?: QueueTools;
  private libraryCache: { at: number; spools: Array<Record<string, any>> } | undefined;
  private web?: Server;
  private studioFiles?: StudioFiles;

  constructor(private readonly env: Env) {}

  /** Connects to the engine that runs this extension; call once, before the server runs. */
  attach(engine: BambuPrinterMCPServer): void {
    this.engine = engine;
    this.setup();
  }

  tools(): Tool[] {
    return ([...setupTools, ...queueTools, ...dryingTools, ...(this.studioFiles ? studioFileTools : [])] as Tool[]).map(tool => ({ ...tool, annotations: { ...STUDIO_ANNOTATIONS[tool.name], ...tool.annotations } }));
  }

  async handle(name: string, args: Record<string, unknown>, context: { signal: AbortSignal }): Promise<Record<string, unknown>> {
    if (isDryingTool(name)) {
      try { return await handleDryingTool(this.drying, args); }
      catch (error) { throw new Error(error instanceof DryingError ? error.message : `AMS drying could not do that: ${messageOf(error)}`); }
    }
    if (name === "studio_take_file" && this.studioFiles) {
      try { return { ...(await this.studioFiles.take(args.studio_workspace, args.studio_path)) }; }
      catch (error) { throw new Error(error instanceof StudioFileError ? error.message : `Print could not take that file: ${messageOf(error)}`); }
    }
    if (isSetupTool(name)) {
      try { return await handlePrinterSetup(args, this.setupPorts()); }
      catch (error) { throw new Error(error instanceof SetupError || error instanceof QueueError ? error.message : `Print could not read that setup: ${messageOf(error)}`); }
    }
    if (isQueueTool(name) && this.queueTools) {
      try { return await this.queueTools.handle(name, args, context.signal); }
      catch (error) { throw new Error(error instanceof QueueError ? error.message : `The print queue could not do that: ${messageOf(error)}`); }
    }
    throw new Error(`Unknown tool ${name}.`);
  }

  start(): void {
    if (this.queue) {
      const seconds = Number(this.env.BAMBU_QUEUE_POLL_SECONDS);
      this.queue.start(Number.isFinite(seconds) && seconds > 0 ? seconds : 30);
    }
    if (this.drying) {
      const seconds = Number(this.env.BAMBU_DRYING_POLL_SECONDS);
      this.drying.start(Number.isFinite(seconds) && seconds > 0 ? seconds : 60);
    }
    this.link?.listen();
    this.startWeb();
  }

  /**
   * The web API for 3D Studio's Print and Printers screens, on WEB_PORT when that is set.
   * It reads through the same engine tools as everything else here, and its three
   * presses go to the queue dispatcher with the view the page showed.
   */
  private startWeb(): void {
    const port = Number(this.env.WEB_PORT);
    if (!Number.isInteger(port) || port <= 0 || this.web) return;
    const behindLabApp = this.env.MCP_HTTP_PLATFORM_AUTH === "1";
    const queue = () => { if (!this.queue) throw new QueueError("The print queue is not set up on this server."); return this.queue; };
    const handler = createPrintWeb({
      printers: () => this.printers(),
      live: async printer => {
        const status = await this.server.readTool("get_printer_status", { printer: printer.serial, detail: "full" });
        const raw = status.raw && typeof status.raw === "object" ? status.raw : {};
        const reported = status.status ?? raw.gcode_state;
        const state = status.connected === false ? null : typeof reported === "string" && /^[A-Za-z_]{1,32}$/.test(reported) ? reported.toUpperCase() : null;
        const trays = state === null ? [] : await this.trays(printer).catch(() => []);
        return readLive(state, raw, trays);
      },
      snapshot: printer => this.queue?.snapshot(printer),
      jobs: printer => (this.queue?.store.read().printers[printer.serial]?.jobs ?? []).map(job => ({
        id: job.id, name: job.name, workspace: job.workspace ?? null, path: job.workspace_path ?? null, quantity: job.quantity, completed: job.completed,
        state: job.state, detail: job.detail, minutes: job.setup.estimate.minutes })),
      confirm: (serial, revision) => queue().confirm(serial, { view: { revision } }),
      control: (serial, action, revision) => queue().control(serial, action, { revision }),
      // Off unless asked for: reading a camera is slow and has not been tried from this page on every printer yet.
      ...(this.env.PRINT_WEB_CAMERA === "1" ? { camera: (printer: WebPrinter) => this.cameraPicture(printer) } : {}),
    }, { requireUser: behindLabApp });
    this.web = createServer((req, res) => { void handler(req, res); });
    this.web.on("error", error => console.error(`[Print web] ${error.message}`));
    this.web.listen(port, this.env.WEB_HOST ?? (behindLabApp ? "0.0.0.0" : "127.0.0.1"), () => console.error(`[Print web] API on port ${port}`));
  }

  private async cameraPicture(printer: WebPrinter): Promise<Buffer | undefined> {
    const file = path.join(os.tmpdir(), `print-camera-${printer.serial}-${newQueueId(4)}.jpg`);
    try {
      const result = await this.server.callTool("camera_snapshot", { printer: printer.serial, save_path: file, timeout_ms: 15_000 }, 30_000);
      return result.isError || !fs.existsSync(file) ? undefined : fs.readFileSync(file);
    } finally { fs.rmSync(file, { force: true }); }
  }

  stop(): void {
    this.queue?.stop();
    this.drying?.stop();
    this.link?.stop();
    this.web?.close();
    this.web = undefined;
  }

  private get server(): BambuPrinterMCPServer {
    if (!this.engine) throw new Error("The print queue is not connected to the printer engine.");
    return this.engine;
  }

  private printers(): PrinterRef[] {
    return this.server.printers();
  }

  private async library(): Promise<Array<Record<string, any>> | null> {
    if (this.libraryCache && Date.now() - this.libraryCache.at < 5 * 60_000) return this.libraryCache.spools;
    const snapshot = await accountManager.listFilamentInventory(process.env);
    const spools = snapshot.spools.map(spool => ({ ...spool,
      load_state: spool.reported_location?.in_printer === true ? "loaded" : spool.reported_location?.in_printer === false ? "not_loaded" : "unknown",
      location: spool.reported_location?.device_name ? { device_name: spool.reported_location.device_name } : null }));
    this.libraryCache = { at: Date.now(), spools };
    return spools;
  }

  private setupPorts() {
    return {
      printer: (wanted: unknown) => {
        if (!this.queueTools) throw new SetupError("Print has no printers set up.");
        return this.queueTools.printerFor(wanted);
      },
      report: async (printer: { serial: string }) => {
        const status = await this.server.readTool("get_printer_status", { printer: printer.serial, detail: "full" });
        if (status.connected === false || !status.raw || typeof status.raw !== "object") throw new Error("The printer could not be read.");
        return status.raw as Record<string, any>;
      },
      nozzles: (report: Record<string, any>) => {
        try { return reportedNozzles(report).map(nozzle => ({ id: nozzle.index, diameter_mm: nozzle.diameter, material: nozzle.type, flow: nozzle.flow })); }
        catch { return undefined; }
      },
      equipment: (printer: { serial: string }) => this.queue?.store.read().equipment[printer.serial],
      library: () => this.library(),
      reelIds: (spools: Array<Record<string, any>>, tagIds: string[]) => {
        const matches = matchFilamentLibrary(spools as any, tagIds.map(tray_uuid => ({ tray_uuid })));
        return new Map(tagIds.flatMap((id, index) => matches[index].status === "matched" ? [[id.toUpperCase(), matches[index].spool_id as string] as const] : []));
      },
    };
  }

  private async live(printer: PrinterRef): Promise<{ state: string | null; nozzles: number[] | null }> {
    const status = await this.server.readTool("get_printer_status", { printer: printer.serial, detail: "full" });
    const raw = status.raw && typeof status.raw === "object" ? status.raw : {};
    const rawState = status.status ?? raw.gcode_state;
    const state = typeof rawState === "string" && /^[A-Za-z_]{1,32}$/.test(rawState) ? rawState.toUpperCase() : null;
    // A display reading for the setup steps only; print_3mf checks the fitted nozzles itself, fresh.
    const info = Array.isArray(raw.device?.nozzle?.info) ? raw.device.nozzle.info : undefined;
    const sizes = info
      ? info.filter((entry: any) => Number(entry?.id) < 16).sort((a: any, b: any) => Number(a.id) - Number(b.id)).map((entry: any) => Number(entry?.diameter))
      : raw.nozzle_diameter !== undefined ? [raw.nozzle_diameter].flat().map(Number) : [];
    return { state: status.connected === false ? null : state, nozzles: sizes.length && sizes.every((size: number) => Number.isFinite(size) && size > 0) ? sizes : null };
  }

  private async trays(printer: PrinterRef): Promise<LoadedTray[]> {
    const inventory = await this.server.readTool("get_printer_filaments", { printer: printer.serial });
    // Which nozzle each AMS feeds comes from the printer's own report. Without it a tray is left open here;
    // print_3mf still checks the feed itself, fresh.
    let feeds = new Map<number, number>();
    try {
      const status = await this.server.readTool("get_printer_status", { printer: printer.serial, detail: "full" });
      if (status.raw && typeof status.raw === "object") feeds = trayFeeds(printer.model, status.raw);
    } catch { /* left open */ }
    return (Array.isArray(inventory.trays) ? inventory.trays : []).map((tray: any) => ({
      slot: typeof tray.slot === "number" ? tray.slot : null, loaded: tray.loaded === true,
      tray_info_idx: tray.tray_info_idx ?? null, tray_type: tray.tray_type ?? null, tray_color: tray.tray_color ?? null,
      label: tray.label ?? null, spool_name: tray.spool_name ?? null,
      nozzle: typeof tray.physical_extruder?.index === "number" ? tray.physical_extruder.index
        : typeof tray.slot === "number" ? feeds.get(tray.slot) ?? null : null,
    }));
  }

  private async print(printer: PrinterRef, job: { file: { path: string; filename: string }; plate_index: number; setup: { bed_type: string | null }; print_options?: PrintOptions }, amsSlots: number[], signal?: AbortSignal): Promise<PrintResult> {
    // Each copy is sent under its own name, so a printer that keeps earlier jobs never sees a clash.
    // The name keeps the file's own ending, because print_3mf chooses how to send a file from it.
    const ending = /\.gcode\.3mf$/i.test(job.file.filename) ? ".gcode.3mf" : ".3mf";
    const stem = job.file.filename.replace(/(\.gcode)?\.3mf$/i, "").slice(0, 40);
    const copy = path.join(path.dirname(job.file.path), `${stem}_${newQueueId(3)}${ending}`);
    fs.copyFileSync(job.file.path, copy);
    try {
      const bedType = bedTypeArgument(job.setup.bed_type);
      const result = await this.server.callTool("print_3mf", {
        printer: printer.serial, three_mf_path: copy, plate_index: job.plate_index, ams_slots: amsSlots, ...(bedType ? { bed_type: bedType } : {}),
        // What the person chose when queueing; anything left out is decided as for a direct print.
        ...printArguments(job.print_options),
      }, 40 * 60_000, signal);
      if (!result.isError) return { ok: true };
      const outcome = result.structured?.printOutcome;
      return { ok: false, outcome: outcome === "not-sent" || outcome === "rejected" ? outcome : "unknown", message: String(result.structured?.message ?? result.text).replace(/^Error: /, "") };
    } finally { fs.rmSync(copy, { force: true }); }
  }

  private setup(): void {
    const env = this.env;
    // 3D Studio workspaces (the Workspace app's `workspaces` share), read only: plates are copied into /data first.
    const studioRoot = (env.STUDIO_WORKSPACE_ROOT ?? "").trim();
    if (studioRoot) {
      const copies = (env.STUDIO_COPY_DIR ?? "").trim() || path.join(env.HOME ?? os.tmpdir(), "studio-files");
      this.studioFiles = new StudioFiles(new WorkspaceStore(path.resolve(studioRoot), "print"), path.resolve(copies));
    }
    const dir = (env.BAMBU_QUEUE_DIR ?? "").trim();
    const dryingDir = (env.BAMBU_DRYING_DIR ?? "").trim();
    let link: HomeAssistantLink | undefined;
    if (dir || dryingDir) {
      try {
        const config = homeAssistantConfig(env);
        if (config) link = new HomeAssistantLink(config, command => { void this.queue?.command(command); }, undefined, undefined, undefined,
          () => { void this.queue?.publishAll(); void this.drying?.publishAll(); });
      } catch (error) {
        console.error(`[Print queue] Home Assistant is not connected: ${error instanceof Error ? error.message : "configuration error"}`);
      }
      this.link = link;
    }
    if (dryingDir) {
      this.drying = new DryingController(new DryingStore(path.resolve(dryingDir)), {
        printers: () => this.printers(),
        read: async (printer, fresh) => {
          const status = await this.server.readTool("get_printer_status", { printer: printer.serial, detail: "full", ...(fresh ? { fresh: true } : {}) });
          if (status.connected === false || !status.raw || typeof status.raw !== "object") throw new Error("The printer could not be read.");
          return readPrinter(status.raw);
        },
        // The engine offers only drying commands, within the AMS limits, and builds them itself.
        send: (printer, command) => this.server.sendAmsDrying(printer.serial, command.mode === 1
          ? { ams_id: Number(command.ams_id), action: "start", temp_c: Number(command.temp), hours: Number(command.duration) }
          : { ams_id: Number(command.ams_id), action: "stop" }),
        ...(link ? { notify: notification => link!.notify(notification), publish: snapshot => link!.fire(DRYING_EVENT, snapshot, "AMS drying") } : {}),
      });
      link?.on(DRYING_COMMAND_EVENT, data => { void this.drying?.command(data); });
    }
    let share: QueueShare | undefined;
    try { share = QueueShare.fromEnv(env); }
    catch (error) { console.error(`[Print queue] Shared queue folder is not set up: ${error instanceof Error ? error.message : "configuration error"}`); }
    // Home Assistant's event and the shared folder each get every snapshot; only the event counts as delivered.
    const publish = link || share ? async (snapshot: Record<string, unknown>) => { share?.write(snapshot); return link ? link.publish(snapshot) : true; } : undefined;
    if (dir) {
      this.queue = new QueueDispatcher(new QueueStore(path.resolve(dir)), {
        printers: () => this.printers(),
        status: printer => this.live(printer),
        trays: printer => this.trays(printer),
        library: async () => libraryReels(await this.library()),
        print: (printer, job, slots, signal) => this.print(printer, job, slots, signal),
        ...(publish ? { publish } : {}),
        ...(link ? { notify: notification => link.notify(notification),
          report: check => link.fire(TASK_CHECK_EVENT, { ...check }, "Print queue") } : {}),
      });
    }
    this.queueTools = new QueueTools(this.queue, {
      inspect: async (filePath, model, plateIndex) => {
        const receipt = await this.server.readTool("inspect_print_file", { file_path: filePath, bambu_model: model, plate_index: plateIndex });
        const inspection = receipt.inspection ?? {};
        const seconds = receipt.sliced?.estimate?.seconds, grams = receipt.sliced?.estimate?.grams;
        return { sha256: String(inspection.sha256 ?? receipt.artifact?.sha256 ?? ""), nozzle_diameters: Array.isArray(inspection.nozzleDiameters) ? inspection.nozzleDiameters.map(Number) : [],
          materials: Array.isArray(inspection.materials) ? inspection.materials.map(String) : [], bed_type: typeof inspection.bedType === "string" ? inspection.bedType : null,
          filament_nozzles: Array.isArray(inspection.filamentNozzleIndices) ? inspection.filamentNozzleIndices.map(Number) : null,
          nozzle_types: Array.isArray(inspection.nozzleTypes) ? inspection.nozzleTypes.map(String) : null,
          nozzle_flows: Array.isArray(inspection.nozzleFlows) ? inspection.nozzleFlows.map(String) : null,
          used_nozzles: Array.isArray(inspection.usedNozzleIndices) ? inspection.usedNozzleIndices.map(Number) : null,
          minutes: typeof seconds === "number" ? Math.round(seconds / 60) : null, grams: typeof grams === "number" ? Math.round(grams * 10) / 10 : null };
      },
      filaments: async (filePath, plateIndex) => (await analyze3MFAmsRequirements(filePath, plateIndex)).filaments.map(filament => ({
        position: filament.filamentPosition, tray_info_idx: filament.tray_info_idx ?? null, type: filament.type ?? null, color: queueRgb(filament.color) })),
      filamentLabel: filament => {
        const product = filament.type ?? "filament";
        const named = filament.tray_info_idx && filament.color ? colourNames().spool(filament.tray_info_idx, filament.color) : undefined;
        return named ? spoolName(product, named) : filament.color ? `${product} #${filament.color}` : product;
      },
      ...(this.studioFiles ? { studio: (workspace: string, studioPath: string) => this.studioFiles!.take(workspace, studioPath)
        .catch(error => { throw new QueueError(error instanceof Error ? error.message : String(error)); }) } : {}),
      presetName: model => BAMBU_MODEL_PRESETS[model],
      live: async printer => ({ ...(await this.live(printer)), trays: await this.trays(printer) }),
      fitted: async printer => {
        const status = await this.server.readTool("get_printer_status", { printer: printer.serial, detail: "full", fresh: true });
        if (status.connected === false || !status.raw || typeof status.raw !== "object") throw new Error("The printer could not be read.");
        const nozzles = reportedNozzles(status.raw);
        if (!nozzles.length) throw new Error("The printer reported no nozzles.");
        return nozzles;
      },
      librarySpools: () => this.library(),
    }, () => this.printers());
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
