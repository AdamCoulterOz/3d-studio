// The frame around every screen (top bar, workspace switcher, step bar) and
// the router that picks the screen from the address after the #.
//
//   #/                         workspaces
//   #/w/<id>                   a workspace's overview
//   #/w/<id>/find[/...]        find a model for it
//   #/w/<id>/design[/<name>]   its designs, in 3D
//   #/w/<id>/slice/<plate file>  one sliced plate's preview
//   #/w/<id>/slice             its sliced plates
//   #/w/<id>/print             its prints
//   #/browse[/...]             look for models without a workspace
//   #/saved  #/printers  #/settings

import { $, esc, icon, hue, toast, afterSignIn } from "./lib.js";
import * as state from "./state.js";
import * as browse from "./views/browse.js";
import { showWorkspaces } from "./views/workspaces.js";
import { showOverview } from "./views/overview.js";
import { showDesign } from "./views/design.js";
import { showSlice } from "./views/slice.js";
import { showPrint, showPrinters } from "./views/print.js";

const view = document.createElement("div"); view.id = "view";
const browseEl = document.createElement("div"); browseEl.id = "browse"; browseEl.hidden = true;
$("#app").append(view, browseEl);
browse.mount(browseEl);

const STEPS = [
  { key: "", label: "Overview", icon: "home" },
  { key: "find", label: "Find" },
  { key: "design", label: "Design" },
  { key: "slice", label: "Slice" },
  { key: "print", label: "Print" },
];

export const route = { name: "", ws: null, step: "", rest: [] };
let leave = null;

function parse() {
  let parts;
  try { parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent); } catch { parts = []; }
  if (parts[0] === "w" && /^[a-z0-9-]{1,48}$/.test(parts[1] || "")) {
    const step = STEPS.some((s) => s.key === (parts[2] || "")) ? parts[2] || "" : "";
    return { name: "workspace", ws: parts[1], step, rest: parts.slice(3) };
  }
  if (["browse", "saved", "settings", "printers"].includes(parts[0])) return { name: parts[0], ws: null, step: "", rest: parts.slice(1) };
  return { name: "home", ws: null, step: "", rest: [] };
}

function stepInfo(key) {
  const w = state.open.data;
  if (key === "find") return w ? { n: w.sources.length, text: w.sources.length ? `${w.sources.length} file${w.sources.length === 1 ? "" : "s"}` : "" } : {};
  if (key === "design") return w ? { n: w.designs.length, text: w.designs.length ? `${w.designs.length} design${w.designs.length === 1 ? "" : "s"}` : "" } : {};
  if (key === "slice") return w ? { n: w.plates.length, text: w.plates.length ? `${w.plates.length} plate${w.plates.length === 1 ? "" : "s"}` : "" } : {};
  if (key === "print") {
    const mine = state.print.queue.filter((q) => q.workspace === route.ws);
    const job = state.print.printers.find((p) => p.job?.workspace === route.ws && p.state === "printing");
    if (job) return { n: 0, text: `Printing ${Math.round(job.job.percent ?? 0)}%` };
    return { n: 0, text: mine.length ? `${mine.length} waiting` : "" };
  }
  return {};
}

function paintShell() {
  const inWs = route.name === "workspace", w = state.open.data, pct = state.printingNow();
  const name = w?.name || state.workspaces.list?.find((x) => x.id === route.ws)?.name || route.ws;
  $("#shell").innerHTML = `
  <header class="top"><div class="top-in">
    <a class="brand" href="#/" title="All workspaces">${icon("cube")}<span>3D Studio</span></a>
    ${inWs ? `<span class="sep">/</span><button class="ws-pick" id="wsPick" aria-haspopup="menu" aria-expanded="false" title="Switch workspace">
      <i class="swatch" style="background:hsl(${hue(route.ws)} 42% 50%)"></i><b>${esc(name)}</b><span class="muted">${icon("chev")}</span></button>` : ""}
    <nav class="nav" aria-label="3D Studio">
      <a href="#/browse" class="${inWs ? "opt " : ""}${route.name === "browse" ? "on" : ""}" title="Look for models">${icon("search")}<span>Browse</span></a>
      <a href="#/printers" class="${route.name === "printers" ? "on" : ""}" title="Printers and the print queue">${icon("printer")}<span>Printers</span>${pct != null ? `<b class="live" title="Printing now">${pct}%</b>` : ""}</a>
      <a href="#/saved" class="${route.name === "saved" ? "on" : ""}" title="Saved models">${icon("heart")}<span>Saved</span></a>
      <a href="#/settings" class="opt ${route.name === "settings" ? "on" : ""}" title="Sign-ins and settings" aria-label="Sign-ins and settings">${icon("gear")}</a>
    </nav>
  </div></header>
  ${inWs ? `<nav class="steps" aria-label="Steps of this job"><div class="steps-in">${STEPS.map((s, i) => {
    const info = stepInfo(s.key), on = s.key === route.step, done = i > 0 && info.n > 0;
    return `${i > 1 ? '<i class="step-gap"></i>' : ""}<a class="step${on ? " on" : ""}${done ? " done" : ""}" href="#/w/${route.ws}${s.key ? "/" + s.key : ""}"${on ? ' aria-current="page"' : ""}>
      <span class="n">${i === 0 ? icon("home") : done && !on ? icon("check") : i}</span>${s.label}${info.text ? `<span class="c">${esc(info.text)}</span>` : ""}</a>`;
  }).join("")}</div></nav>` : ""}`;
  document.body.classList.toggle("in-ws", inWs);
  $("#wsPick")?.addEventListener("click", toggleSwitcher);
}

// The workspace switcher: a small menu under the workspace's name. Picking one keeps you on the same step.
function closeSwitcher() { $("#wsMenu")?.remove(); $("#wsPick")?.setAttribute("aria-expanded", "false"); }
async function toggleSwitcher(e) {
  e.stopPropagation();
  if ($("#wsMenu")) return closeSwitcher();
  const btn = $("#wsPick"), box = btn.getBoundingClientRect();
  const menu = document.createElement("div"); menu.id = "wsMenu"; menu.className = "menu card"; menu.setAttribute("role", "menu");
  menu.style.left = Math.max(8, Math.min(box.left, innerWidth - 328)) + "px"; menu.style.top = box.bottom + 6 + "px";
  menu.innerHTML = '<div class="muted small" style="padding:10px 12px">Loading…</div>';
  document.body.append(menu); btn.setAttribute("aria-expanded", "true");
  const list = await state.loadWorkspaces(true);
  if (!menu.isConnected) return;
  const step = route.step === "find" || route.step === "design" || route.step === "slice" || route.step === "print" ? "/" + route.step : "";
  menu.innerHTML = (list || []).map((x) => `<a role="menuitem" href="#/w/${x.id}${step}" class="${x.id === route.ws ? "on" : ""}"><i class="swatch" style="background:hsl(${hue(x.id)} 42% 50%)"></i><span class="grow">${esc(x.name)}</span>${x.id === route.ws ? icon("check") : ""}</a>`).join("") +
    (list ? "" : `<div class="error small" style="padding:10px 12px">${esc(state.workspaces.error || "Couldn't load workspaces.")}</div>`) +
    `<hr><a role="menuitem" href="#/">${icon("home")}<span class="grow">All workspaces</span></a>`;
  ($(".on", menu) || $("a", menu))?.focus();
}
document.addEventListener("click", (e) => { if (!e.target.closest("#wsMenu")) closeSwitcher(); else if (e.target.closest("a")) closeSwitcher(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("#wsMenu")) { closeSwitcher(); $("#wsPick")?.focus(); } });

const scrollAt = new Map();
let lastHash = null;
function go() {
  // A sign-in that went through another site comes back as #notice=…
  const raw = location.hash.replace(/^#/, "");
  if (raw.startsWith("notice=")) { let text = ""; try { text = decodeURIComponent(raw.slice(7)); } catch {} toast(text); history.replaceState(null, "", "#/settings"); }
  if (lastHash != null) scrollAt.set(lastHash, scrollY);
  lastHash = location.hash;
  Object.assign(route, parse());
  closeSwitcher();
  leave?.(); leave = null;

  const browsing = route.name === "browse" || route.name === "saved" || route.name === "settings" || (route.name === "workspace" && route.step === "find");
  view.hidden = browsing; browseEl.hidden = !browsing;
  if (!browsing) { view.innerHTML = ""; browse.hide(); }
  if (route.name === "workspace") { if (state.open.id !== route.ws) state.loadWorkspace(route.ws); }
  else if (state.open.id) state.loadWorkspace(null);
  paintShell();

  const base = route.name === "workspace" ? `#/w/${route.ws}/find` : "#/browse";
  if (browsing) browse.show({ kind: route.name === "saved" ? "saved" : route.name === "settings" ? "settings" : "find", base, ws: route.ws, rest: route.rest });
  else if (route.name === "home") { document.title = "3D Studio"; leave = showWorkspaces(view); }
  else if (route.name === "printers") { document.title = "Printers · 3D Studio"; leave = showPrinters(view); }
  else if (route.step === "") leave = showOverview(view, route.ws);
  else if (route.step === "design") leave = showDesign(view, route.ws, route.rest[0]);
  else if (route.step === "slice") leave = showSlice(view, route.ws, route.rest);
  else if (route.step === "print") leave = showPrint(view, route.ws);

  const y = scrollAt.get(location.hash) || 0;
  requestAnimationFrame(() => scrollTo(0, browsing && browse.keepsScroll() ? y : 0));
}

// The shell shows counts and the live print, so it repaints when either changes.
// It keeps the switcher's focus by not repainting while its menu is open.
state.watch(() => { if (!$("#wsMenu")) paintShell(); });
afterSignIn();
addEventListener("hashchange", go);
state.loadWorkspaces();
state.startPrintPolling();
go();
