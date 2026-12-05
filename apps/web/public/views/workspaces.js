// Home: every workspace as a card, newest first, and a way to start a new one.

import { $, esc, icon, ago, plural, hue, api, wsFile } from "../lib.js";
import * as state from "../state.js";

/** A drawn stand-in for a workspace with no picture yet. */
export function placeholder(id) {
  const h = hue(id);
  return `<svg viewBox="0 0 300 150" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><ellipse cx="150" cy="118" rx="80" ry="12" fill="rgba(0,0,0,.10)"/>
    <polygon points="150,34 214,62 150,90 86,62" fill="hsl(${h} 42% 62%)"/><polygon points="86,62 150,90 150,124 86,96" fill="hsl(${h} 40% 46%)"/><polygon points="150,90 214,62 214,96 150,124" fill="hsl(${h} 38% 36%)"/></svg>`;
}
export const cover = (w) => w.cover ? `<img loading="lazy" src="${esc(wsFile(w.id, w.cover, true))}" alt="">` : placeholder(w.id);

function status(w) {
  const job = state.print.printers.find((p) => p.job?.workspace === w.id && p.state === "printing");
  if (job) return `Printing on ${job.name}, ${Math.round(job.job.percent ?? 0)}%`;
  if (state.print.queue.some((q) => q.workspace === w.id)) return "Waiting to print";
  const c = w.counts || {};
  if (c.plates) return "Sliced, ready to print";
  if (c.designs) return "Designed, ready to slice";
  if (c.sources) return "Files added";
  return "Nothing here yet";
}

export async function newWorkspace() {
  const d = document.createElement("dialog"); d.className = "sheet";
  d.innerHTML = `<form method="dialog"><h2>New workspace</h2>
    <label for="nwName">What are you making?</label><input class="field" id="nwName" maxlength="80" placeholder="Headphone stand" autocomplete="off" required>
    <label for="nwNotes">Notes (optional)</label><input class="field" id="nwNotes" maxlength="400" placeholder="Anything worth remembering about this job" autocomplete="off">
    <p class="error small" id="nwErr" style="margin-top:8px"></p>
    <div class="row"><button class="btn ghost" value="cancel" formnovalidate>Cancel</button><button class="btn primary" id="nwGo" value="ok">Create</button></div></form>`;
  document.body.append(d); d.showModal();
  d.addEventListener("close", () => d.remove());
  $("form", d).addEventListener("submit", async (e) => {
    if (e.submitter?.value !== "ok") return;
    e.preventDefault(); $("#nwGo", d).disabled = true;
    try {
      const r = await api("workspace/api/workspaces", { body: { name: $("#nwName", d).value, notes: $("#nwNotes", d).value } });
      d.close(); await state.loadWorkspaces(true); location.hash = `#/w/${r.id}`;
    } catch (err) { $("#nwErr", d).textContent = err.message; $("#nwGo", d).disabled = false; }
  });
}

export function showWorkspaces(el) {
  const paint = () => {
    const list = state.workspaces.list;
    const head = `<div class="head"><div class="grow"><h1>Workspaces</h1><p>One workspace per job. Find a model, design, slice and print, all in one place.</p></div>
      <button class="btn primary" id="newWs">${icon("plus")}New workspace</button></div>`;
    if (!list) {
      el.innerHTML = head + (state.workspaces.error ? `<div class="empty"><p class="error">${esc(state.workspaces.error)}</p><p style="margin-top:10px"><button class="btn" id="retry">Try again</button></p></div>`
        : `<div class="grid ws-grid">${'<div class="card ws-card"><div class="thumb sk"></div><div class="body"><div class="sk" style="height:18px;width:60%"></div><div class="sk" style="height:12px;width:40%;margin-top:8px"></div></div></div>'.repeat(3)}</div>`);
    } else {
      el.innerHTML = head + `<div class="grid ws-grid">${list.map((w) => {
        const c = w.counts || {}, printing = state.print.printers.some((p) => p.job?.workspace === w.id) || state.print.queue.some((q) => q.workspace === w.id);
        const bar = [c.sources, c.designs, c.plates].map((n) => `<span class="${n ? "done" : ""}"></span>`).join("") + `<span class="${printing ? "now" : ""}"></span>`;
        return `<a class="card ws-card" href="#/w/${w.id}"><div class="thumb">${cover(w)}</div><div class="body">
          <h3>${esc(w.name)}</h3><div class="small soft">${esc(status(w))}</div>
          <div class="mini" title="Find, Design, Slice, Print">${bar}</div>
          <div class="small muted" style="margin-top:8px">${plural(w.files, "file")} · ${esc(ago(w.updated))}</div></div></a>`;
      }).join("")}<button class="card new" id="newWs2"><span>${icon("plus")}<span style="display:block;margin-top:6px">${list.length ? "Start a new job" : "Start your first job"}</span></span></button></div>`;
    }
    $("#newWs", el).onclick = newWorkspace; $("#newWs2", el)?.addEventListener("click", newWorkspace);
    $("#retry", el)?.addEventListener("click", () => state.loadWorkspaces(true));
  };
  paint();
  state.loadWorkspaces(true);
  return state.watch(paint);
}
