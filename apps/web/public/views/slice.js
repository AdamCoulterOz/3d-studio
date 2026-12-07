// The Slice step: the sliced plates in this workspace's slice/ folder. Each opens in a 3D preview (preview.js).

import { $, esc, icon, clock, size, plural, IMAGE, wsFile } from "../lib.js";
import * as state from "../state.js";
import { showPreview } from "./preview.js";

const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const stem = (p) => base(p).replace(/(\.gcode)?\.[a-z0-9]+$/i, "");

/** The preview's address for a plate: its path under slice/, part by part. */
const previewLink = (id, path) => `#/w/${id}/slice/${path.split("/").slice(1).map(encodeURIComponent).join("/")}`;

export function showSlice(el, id, rest = []) {
  if (rest.length) return showPreview(el, id, "slice/" + rest.join("/"));
  const paint = () => {
    if (state.open.id !== id) return;
    const w = state.open.data;
    const head = "";
    if (!w) { el.innerHTML = head + (state.open.error ? `<div class="empty"><p class="error">${esc(state.open.error)}</p></div>` : `<div class="grid plates">${'<div class="sk" style="height:180px"></div>'.repeat(2)}</div>`); return; }
    document.title = `Slice · ${w.name} · 3D Studio`;
    if (!w.plates.length) {
      el.innerHTML = head + `<div class="empty"><h2>Nothing sliced yet</h2><p>${w.designs.length || w.sources.length ? "Ask Claude to slice this workspace. It picks the printer, filament and settings with you, checks the result and saves the plates here." : "Add a model or a design first, then ask Claude to slice it."}</p>
        <p style="margin-top:14px"><a class="btn" href="#/w/${id}/${w.designs.length ? "design" : "find"}">${w.designs.length ? "Open the designs" : "Find a model"}</a></p></div>`;
      return;
    }
    // A picture saved beside a plate with the same name is its preview.
    const pics = new Map(w.sliced.filter((f) => IMAGE.test(f.path)).map((f) => [stem(f.path), f]));
    const queued = (f) => state.print.queue.find((q) => q.workspace === id && q.path === f.path);
    const printing = (f) => state.print.printers.find((p) => p.job?.workspace === id && p.job?.path === f.path && p.state === "printing");
    el.innerHTML = head + `<div class="grid plates">${w.plates.map((f) => {
      const pic = pics.get(stem(f.path)), src = f.source || {}, job = printing(f), q = queued(f);
      const made = [src.printer, src.filament, src.profile].filter(Boolean).join(" · ");
      return `<article class="card plate"><a class="thumb" href="${esc(previewLink(id, f.path))}" title="Preview this plate">${pic ? `<img loading="lazy" src="${esc(wsFile(id, pic.path, true))}" alt="">` : icon("layers")}</a><div>
        <div class="row" style="margin-bottom:8px"><h3 class="grow">${esc(stem(f.path))}</h3>${job ? `<span class="chip accent">Printing ${Math.round(job.job.percent ?? 0)}%</span>` : q ? '<span class="chip accent">In the queue</span>' : ""}</div>
        ${made ? `<div class="small soft">${esc(made)}</div>` : ""}
        <div class="small muted">${esc([size(f.size), "Sliced " + clock(f.modified)].filter(Boolean).join(" · "))}</div>
        <div class="row" style="margin-top:14px"><a class="btn sm primary" href="${esc(previewLink(id, f.path))}">${icon("layers")}Preview</a><a class="btn sm" href="${esc(wsFile(id, f.path))}">${icon("down")}Download</a></div></div></article>`;
    }).join("")}</div>
    <p class="note small" style="margin-top:16px">To print ${w.plates.length === 1 ? "this plate" : "these plates"}, ask Claude to add ${w.plates.length === 1 ? "it" : "them"} to the print queue. ${plural(w.plates.length, "plate")} here.</p>`;
  };
  paint();
  state.refreshWorkspace();
  return state.watch(paint);
}
