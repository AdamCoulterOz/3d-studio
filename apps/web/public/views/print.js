// The Print step and the Printers screen: what each printer is doing and what is
// waiting to print. A plate is only sent once you say the printer is ready.

import { $, $$, esc, icon, duration, api, toast } from "../lib.js";
import * as state from "../state.js";

const STATE = { printing: ["Printing", "accent"], paused: ["Paused", "warn"], ready: ["Ready", "good"], finished: ["Finished", "good"], error: ["Needs attention", "bad"], offline: ["Offline", ""] };
const QUEUE = { printing: ["Printing", "accent"], waiting: ["Waiting", ""], needs_setup: ["Needs setup", "warn"], starting: ["Starting", "accent"], held: ["On hold", ""], failed: ["Didn't start", "bad"] };

function printerCard(p) {
  const [word, tone] = STATE[p.state] || [p.state || "Unknown", ""], j = p.job;
  const pct = Math.round(j?.percent ?? 0);
  return `<article class="card printer"><div class="row"><h3 class="grow">${esc(p.name)}</h3><span class="chip ${tone}">${esc(word)}</span></div>
    <div class="cam">${p.camera ? `<span class="chip">Camera</span><img src="print/api/printers/${encodeURIComponent(p.id)}/camera.jpg?t=${Math.floor(Date.now() / 10000)}" alt="The ${esc(p.name)}'s camera" data-cam>` : "No camera picture"}</div>
    <div class="row"><b class="grow">${j ? esc(j.name || "Printing") : "Nothing printing"}</b><span class="small muted">${j && j.minutes_left != null ? esc(duration(j.minutes_left)) + " left" : ""}</span></div>
    <div class="bar" style="margin:8px 0 12px"><i style="width:${j ? pct : 0}%"></i></div>
    <div class="kv">${j && j.layers ? `<div><span>Layer</span><b>${esc(j.layer ?? 0)} / ${esc(j.layers)}</b></div>` : ""}${p.nozzle_c != null ? `<div><span>Nozzle</span><b>${Math.round(p.nozzle_c)} °C</b></div>` : ""}${p.bed_c != null ? `<div><span>Bed</span><b>${Math.round(p.bed_c)} °C</b></div>` : ""}
      ${p.trays?.length ? `<div><span>Filament</span><b class="ams">${p.trays.map((t) => `<i style="background:${/^#[0-9a-f]{6}$/i.test(t.color || "") ? t.color : "transparent"}" title="${esc([t.material, t.name].filter(Boolean).join(" · "))}"></i>`).join("")}</b></div>` : ""}</div></article>`;
}

// A press names the printer and the view of its queue this page was showing; the Print app refuses any other.
const press = (q) => `data-printer="${esc(q.printer_id)}" data-rev="${esc(q.revision || "")}"`;

function queueRows(items, withWorkspace) {
  const names = new Map((state.workspaces.list || []).map((w) => [w.id, w.name]));
  return items.map((q, i) => {
    const [word, tone] = QUEUE[q.state] || [q.state || "", ""];
    return `<div class="item"><span class="pos">${i + 1}</span><div class="grow"><b>${esc(q.name)}</b><span class="small muted">${esc([withWorkspace && q.workspace ? names.get(q.workspace) || q.workspace : "", q.printer, q.minutes ? duration(q.minutes) : ""].filter(Boolean).join(" · "))}</span></div>
      <span class="chip ${tone}">${esc(q.state === "printing" && q.percent != null ? `Printing ${Math.round(q.percent)}%` : word)}</span>
      ${q.can?.includes("confirm") ? `<button class="btn sm primary" data-act="confirm" ${press(q)}>Printer is ready, send it</button>` : ""}
      ${q.can?.includes("pause") ? `<button class="btn sm" data-act="pause" ${press(q)}>Pause queue</button>` : ""}${q.can?.includes("resume") ? `<button class="btn sm" data-act="resume" ${press(q)}>Resume queue</button>` : ""}
      ${q.needs?.length ? `<ul class="needs">${q.needs.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : q.detail ? `<p class="needs small muted">${esc(q.detail)}</p>` : ""}</div>`;
  }).join("");
}

function wire(el) {
  $$("[data-act]", el).forEach((b) => b.onclick = async () => {
    const act = b.dataset.act;
    if (act === "confirm" && !confirm("Is the bed clear and everything on the list done? The print starts straight away.")) return;
    b.disabled = true;
    try { const r = await api(`print/api/printers/${encodeURIComponent(b.dataset.printer)}/queue/${act}`, { body: { revision: b.dataset.rev } }); toast(r.message || "Done."); }
    catch (e) { toast(e.message); }
    state.loadPrint();
  });
  // A camera picture that fails to load just leaves the dark box.
  $$("img[data-cam]", el).forEach((img) => img.onerror = () => img.remove());
}

const offline = () => `<div class="empty"><h2>The printers aren't connected to this page yet</h2><p>Printing still works through Claude: ask it to show the queue or start a print.</p></div>`;

export function showPrint(el, id) {
  const paint = () => {
    const w = state.open.id === id ? state.open.data : null;
    document.title = `Print · ${w?.name || "Workspace"} · 3D Studio`;
    const head = `<div class="head"><div class="grow"><h1>Print</h1><p>This job's prints. Nothing is sent to a printer until you say it is ready.</p></div><a class="btn" href="#/printers">All printers</a></div>`;
    if (state.print.available === false) { el.innerHTML = head + offline(); return; }
    if (state.print.available == null) { el.innerHTML = head + (state.print.error ? `<div class="empty"><p class="error">${esc(state.print.error)}</p></div>` : '<div class="sk" style="height:220px"></div>'); return; }
    const busy = state.print.printers.filter((p) => p.job?.workspace === id), mine = state.print.queue.filter((q) => q.workspace === id);
    el.innerHTML = head + (busy.length ? `<div class="grid printers">${busy.map(printerCard).join("")}</div>` : "") +
      (mine.length ? `<section class="card pad queue"><h3>Queue for this workspace</h3><div class="list">${queueRows(mine)}</div></section>`
        : busy.length ? "" : `<div class="empty"><h2>Nothing from this job is printing or waiting</h2><p>${w?.plates.length ? "Ask Claude to add a sliced plate to the print queue." : "Slice something first, then ask Claude to queue it."}</p></div>`);
    wire(el);
  };
  paint(); state.loadPrint();
  return state.watch(paint);
}

export function showPrinters(el) {
  const paint = () => {
    const head = `<div class="head"><div class="grow"><h1>Printers</h1><p>Every printer and everything waiting to print, across all workspaces.</p></div></div>`;
    if (state.print.available === false) { el.innerHTML = head + offline(); return; }
    if (state.print.available == null) { el.innerHTML = head + (state.print.error ? `<div class="empty"><p class="error">${esc(state.print.error)}</p></div>` : `<div class="grid printers">${'<div class="sk" style="height:320px"></div>'.repeat(2)}</div>`); return; }
    el.innerHTML = head + `<div class="grid printers">${state.print.printers.map(printerCard).join("") || '<p class="muted">No printers on the account.</p>'}</div>
      <section class="card pad queue"><h3>Print queue</h3>${state.print.queue.length ? `<div class="list">${queueRows(state.print.queue, true)}</div>` : '<p class="muted" style="margin-top:6px">Nothing is waiting to print.</p>'}</section>`;
    wire(el);
  };
  paint(); state.loadPrint();
  return state.watch(paint);
}
