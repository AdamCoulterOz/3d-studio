// What the page knows right now, shared by the shell and every screen:
// the workspace list, the open workspace, and what the printers are doing.

import { api } from "./lib.js";

const listeners = new Set();
/** Run fn whenever shared state changes. Returns a function that stops it. */
export function watch(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function changed() { for (const fn of [...listeners]) fn(); }

// ---------- workspaces ----------
export const workspaces = { list: null, error: null };
let listLoading = null;
export function loadWorkspaces(force) {
  if (workspaces.list && !force) return Promise.resolve(workspaces.list);
  listLoading ??= api("workspace/api/workspaces")
    .then((r) => { workspaces.list = r.workspaces; workspaces.error = null; }, (e) => { workspaces.error = e.message; })
    .finally(() => { listLoading = null; changed(); });
  return listLoading.then(() => workspaces.list);
}

/** The open workspace: its record, files and log, with the files sorted into the job's steps. */
export const open = { id: null, data: null, error: null };
let openToken = 0;
export async function loadWorkspace(id, { quiet } = {}) {
  const token = ++openToken;
  if (open.id !== id) { open.id = id; open.data = null; open.error = null; if (!quiet) changed(); }
  if (!id) return null;
  try {
    const w = await api(`workspace/api/w/${id}`);
    if (token !== openToken) return open.data;
    open.data = shape(w); open.error = null;
  } catch (e) {
    if (token !== openToken) return open.data;
    open.error = e.message; if (e.status === 404) open.data = null;
  }
  changed();
  return open.data;
}
export const refreshWorkspace = () => open.id ? loadWorkspace(open.id, { quiet: true }) : Promise.resolve(null);

const PLATE = /\.(3mf|gcode)$/i;
function shape(w) {
  const files = w.files || [];
  const sources = files.filter((f) => f.path.startsWith("sources/"));
  const sliced = files.filter((f) => f.path.startsWith("slice/"));
  const designs = new Map();
  for (const f of files) {
    const m = /^design\/([^/]+)\/(.+)$/.exec(f.path);
    if (!m) continue;
    const d = designs.get(m[1]) ?? { name: m[1], files: [], modified: "" };
    d.files.push(f); if (f.modified > d.modified) d.modified = f.modified;
    if (m[2] === "renders/perspective.png") d.render = f.path;
    designs.set(m[1], d);
  }
  return { ...w, files, sources, sliced, plates: sliced.filter((f) => PLATE.test(f.path)), designs: [...designs.values()] };
}

// ---------- printers ----------
// Print's web API. Until that app offers one, available stays false and the page says so.
export const print = { available: null, printers: [], queue: [], error: null };
let printTimer = null, printLoading = null;
export function loadPrint() {
  printLoading ??= Promise.all([api("print/api/printers"), api("print/api/queue")])
    .then(([p, q]) => { Object.assign(print, { available: true, printers: p.printers || [], queue: q.items || [], error: null }); },
      (e) => { if (e.status === 404 || e.status >= 502) print.available = false; else print.error = e.message; })
    .finally(() => { printLoading = null; changed(); });
  return printLoading;
}
/** Keep the printers fresh while the page is open and in view. */
export function startPrintPolling() {
  if (printTimer) return;
  const tick = async () => {
    // Keeps asking even when Print isn't answering (a restart, a deploy), just less often, so the screens come back by themselves.
    if (!document.hidden) await loadPrint();
    printTimer = setTimeout(tick, print.available === false ? 60000 : print.printers.some((p) => p.job) ? 10000 : 30000);
  };
  tick();
}
/** The busiest print's percentage, for the top bar. */
export function printingNow() {
  const jobs = print.printers.filter((p) => p.job && p.state === "printing");
  return jobs.length ? Math.round(Math.max(...jobs.map((p) => p.job.percent ?? 0))) : null;
}
