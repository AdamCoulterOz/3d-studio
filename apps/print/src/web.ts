/**
 * The web API behind 3D Studio's Print and Printers screens (apps/web draws them).
 * It shows what each printer is doing and what is queued, and passes on three
 * presses: "the printer is ready", pause and resume. Those go through the queue
 * dispatcher with the view the page was showing, so every check the queue makes
 * for Home Assistant's buttons is made for the page's buttons too.
 *
 *   GET  /api/printers                          every printer: state, current print, temperatures, loaded filament
 *   GET  /api/queue[?workspace=<id>]            every queued job, in order, with what its printer needs first
 *   POST /api/printers/<serial>/queue/<action>  confirm | pause | resume, body { revision }
 *   GET  /api/printers/<serial>/camera.jpg      the camera's latest picture
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export interface WebPrinter { name: string; serial: string; model: string }

/** What the printer reported when last read. Any part may be missing. */
export interface LiveReading {
  /** IDLE, RUNNING, PAUSE, FINISH, FAILED, ... or null when the printer could not be read. */
  state: string | null;
  job_name: string | null;
  percent: number | null;
  minutes_left: number | null;
  layer: number | null;
  layers: number | null;
  nozzle_c: number | null;
  bed_c: number | null;
  trays: Array<{ color: string | null; material: string | null; name: string | null }>;
}

export interface WebPorts {
  printers(): WebPrinter[];
  /** The printer's last report. May be a few seconds old. */
  live(printer: WebPrinter): Promise<LiveReading>;
  /** The queue's own view of a printer (QueueDispatcher.snapshot), or undefined when there is no queue. */
  snapshot(printer: WebPrinter): Record<string, any> | undefined;
  /** The queued jobs in order, with what the page needs of each. */
  jobs(printer: WebPrinter): Array<{ id: string; name: string; workspace: string | null; path: string | null; quantity: number; completed: number; state: string; detail: string | null; minutes: number | null }>;
  confirm(serial: string, revision: unknown): Promise<Record<string, any>>;
  control(serial: string, action: "pause" | "resume", revision: unknown): Promise<Record<string, any>>;
  /** A JPEG from the printer's camera, or undefined when it has none to give. */
  camera?(printer: WebPrinter): Promise<Buffer | undefined>;
  now?(): number;
}

const LIVE_MS = 5_000;
const CAMERA_MS = 10_000;

const STATES: Record<string, string> = { RUNNING: "printing", PREPARE: "printing", SLICING: "printing", PAUSE: "paused", IDLE: "ready", FINISH: "finished", FAILED: "error" };
/** The printer's reported state in the page's words. */
export function printerState(state: string | null): string {
  return state === null ? "offline" : STATES[state] ?? "ready";
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" }).end(JSON.stringify(body));
}

/** A change must carry the page's header and come from the page's own site, so another site in the same browser can't make it. */
function fromThePage(req: IncomingMessage): boolean {
  if (req.headers["x-studio"] !== "1") return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers["x-forwarded-host"] ?? req.headers.host;
  try { return new URL(origin).host === host; } catch { return false; }
}

async function readJson(req: IncomingMessage, max = 4096): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new Error("Request too large.");
    chunks.push(chunk as Buffer);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function createPrintWeb(ports: WebPorts, options: { requireUser?: boolean } = {}) {
  const now = () => ports.now?.() ?? Date.now();
  const readings = new Map<string, { at: number; value: Promise<LiveReading> }>();
  const pictures = new Map<string, { at: number; done: boolean; value: Promise<Buffer | undefined> }>();
  const offline: LiveReading = { state: null, job_name: null, percent: null, minutes_left: null, layer: null, layers: null, nozzle_c: null, bed_c: null, trays: [] };

  // Several page loads close together share one read of the printer.
  function live(printer: WebPrinter): Promise<LiveReading> {
    const cached = readings.get(printer.serial);
    if (cached && now() - cached.at < LIVE_MS) return cached.value;
    const value = ports.live(printer).catch(() => offline);
    readings.set(printer.serial, { at: now(), value });
    return value;
  }

  function queueItems(printer: WebPrinter, reading: LiveReading | undefined) {
    const snapshot = ports.snapshot(printer);
    if (!snapshot) return [];
    const revision = typeof snapshot.revision === "string" ? snapshot.revision : null;
    const paused = snapshot.paused === true;
    const steps: string[] = Array.isArray(snapshot.steps) ? snapshot.steps.map(String) : [];
    return ports.jobs(printer).map((job, index) => {
      const head = index === 0;
      // Only the job at the front can be acted on; the rest wait their turn.
      const state = !head ? "waiting" : paused ? "held"
        : job.state === "awaiting_setup" ? "needs_setup" : job.state === "printing" ? "printing" : job.state === "starting" ? "starting"
        : job.state === "needs_attention" ? "failed" : "waiting";
      const can: string[] = [];
      if (head && revision) {
        if (state === "needs_setup") can.push("confirm");
        can.push(paused ? "resume" : "pause");
      }
      return {
        id: job.id, printer_id: printer.serial, printer: printer.name, name: job.name, workspace: job.workspace, path: job.path,
        copy: Math.min(job.completed + 1, job.quantity), quantity: job.quantity, minutes: job.minutes,
        state, detail: head ? job.detail : null, needs: head && state === "needs_setup" ? steps : [],
        percent: head && state === "printing" ? reading?.percent ?? null : null,
        can, revision: head ? revision : null,
      };
    });
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try { url = new URL(req.url ?? "/", "http://local"); } catch { return void res.writeHead(400).end("Bad request"); }
    const p = url.pathname;
    try {
      if (p === "/healthz") return void res.writeHead(200).end("ok");
      // Behind lab-app every request carries who is signed in; without that, nothing here answers.
      if (options.requireUser && !req.headers["x-auth-user"] && !req.headers["x-auth-email"]) return send(res, 401, { error: "sign_in_required" });
      const printers = ports.printers();

      if (p === "/api/printers" && req.method === "GET") {
        const out = await Promise.all(printers.map(async printer => {
          const reading = await live(printer);
          const state = printerState(reading.state);
          const busy = state === "printing" || state === "paused";
          // When the queue started this print, it knows which job and workspace it is.
          const head = ports.jobs(printer)[0];
          const queued = busy && head && (head.state === "printing" || head.state === "starting") ? head : undefined;
          return {
            id: printer.serial, name: printer.name, model: printer.model, state,
            job: busy ? { name: queued?.name ?? reading.job_name ?? "A print", workspace: queued?.workspace ?? null, path: queued?.path ?? null,
              percent: reading.percent, minutes_left: reading.minutes_left, layer: reading.layer, layers: reading.layers } : null,
            nozzle_c: reading.nozzle_c, bed_c: reading.bed_c, trays: reading.trays, camera: Boolean(ports.camera) && reading.state !== null,
          };
        }));
        return send(res, 200, { printers: out });
      }

      if (p === "/api/queue" && req.method === "GET") {
        const workspace = url.searchParams.get("workspace");
        const items = (await Promise.all(printers.map(async printer => queueItems(printer, await live(printer))))).flat();
        return send(res, 200, { items: workspace ? items.filter(item => item.workspace === workspace) : items });
      }

      const action = /^\/api\/printers\/([A-Za-z0-9]{1,64})\/queue\/(confirm|pause|resume)$/.exec(p);
      if (action && req.method === "POST") {
        if (!fromThePage(req)) return send(res, 403, { error: "forbidden", message: "That request did not come from the 3D Studio page." });
        const printer = printers.find(entry => entry.serial === action[1]);
        if (!printer) return send(res, 404, { error: "not_found", message: "There is no such printer." });
        const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
        // The page must say which view of the queue it was showing; the dispatcher refuses any other.
        if (typeof body.revision !== "string") return send(res, 400, { error: "revision_needed", message: "The page did not say which view of the queue it was showing. Refresh and try again." });
        try {
          if (action[2] === "confirm") {
            const result = await ports.confirm(printer.serial, body.revision);
            readings.delete(printer.serial);
            return send(res, 200, result.started
              ? { ok: true, started: true, message: `${result.name} is starting on ${printer.name}.` }
              : { ok: true, started: false, message: `Not started: ${result.reason}`, steps: result.steps ?? [] });
          }
          await ports.control(printer.serial, action[2] as "pause" | "resume", body.revision);
          return send(res, 200, { ok: true, message: action[2] === "pause" ? `${printer.name}'s queue is paused. A print already running carries on.` : `${printer.name}'s queue is running again.` });
        } catch (error) {
          // The dispatcher's refusals are written for a person; pass them on as they are.
          return send(res, 409, { error: "refused", message: error instanceof Error ? error.message : "The queue refused that." });
        }
      }

      const camera = /^\/api\/printers\/([A-Za-z0-9]{1,64})\/camera\.jpg$/.exec(p);
      if (camera && req.method === "GET") {
        const printer = printers.find(entry => entry.serial === camera[1]);
        if (!printer || !ports.camera) return send(res, 404, { error: "not_found" });
        let cached = pictures.get(printer.serial);
        // A read can take longer than a picture stays fresh; a second one never starts beside it.
        if (!cached || (cached.done && now() - cached.at >= CAMERA_MS)) {
          const read = { at: now(), done: false, value: ports.camera(printer).catch(() => undefined) };
          void read.value.then(() => { read.done = true; read.at = now(); });
          pictures.set(printer.serial, cached = read);
        }
        const picture = await cached.value;
        if (!picture?.length) return send(res, 404, { error: "no_picture" });
        res.writeHead(200, { "content-type": "image/jpeg", "content-length": String(picture.length), "cache-control": "no-store", "x-content-type-options": "nosniff" });
        return void res.end(picture);
      }

      send(res, 404, { error: "not_found" });
    } catch (error) {
      console.error(`[Print web] ${error instanceof Error ? error.message : "request failed"}`);
      if (!res.headersSent) send(res, 500, { error: "internal" });
      else res.destroy();
    }
  };
}

const number = (value: unknown): number | null => {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/** Picks what the page shows out of a printer's raw report (the fields Bambu printers push). */
export function readLive(state: string | null, raw: Record<string, any>, trays: Array<{ loaded: boolean; tray_color?: string | null; tray_type?: string | null; label?: string | null; spool_name?: string | null }>): LiveReading {
  const name = typeof raw.subtask_name === "string" && raw.subtask_name.trim() ? raw.subtask_name.trim().slice(0, 120) : null;
  const layers = number(raw.total_layer_num);
  return {
    state, job_name: name,
    percent: number(raw.mc_percent), minutes_left: number(raw.mc_remaining_time),
    layer: number(raw.layer_num), layers: layers && layers > 0 ? layers : null,
    nozzle_c: number(raw.nozzle_temper), bed_c: number(raw.bed_temper),
    trays: trays.filter(tray => tray.loaded).map(tray => ({
      color: typeof tray.tray_color === "string" && /^[0-9a-f]{6}/i.test(tray.tray_color) ? `#${tray.tray_color.slice(0, 6).toLowerCase()}` : null,
      material: tray.tray_type ?? null, name: tray.spool_name ?? tray.label ?? null,
    })),
  };
}
