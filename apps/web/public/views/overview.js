// A workspace's front page: what to do next, one card per step, and what happened so far.

import { $, $$, esc, icon, clock, ago, size, plural, api, toast, IMAGE, wsFile } from "../lib.js";
import * as state from "../state.js";

const APP = { workspace: "Workspace", browse: "Find", model: "Design", slice: "Slice", print: "Print" };
const base = (p) => p.slice(p.lastIndexOf("/") + 1);

function from(f) {
  const s = f.source || {};
  if (s.site) return { printables: "Printables", makerworld: "MakerWorld", thingiverse: "Thingiverse" }[s.site] || String(s.site);
  if (s.url) { try { return new URL(s.url).hostname; } catch { return "Link"; } }
  if (s.upload !== undefined) return "Upload";
  return APP[f.added_by] || "";
}
const thumb = (id, f) => `<div class="thumb">${IMAGE.test(f.path) ? `<img loading="lazy" src="${esc(wsFile(id, f.path, true))}" alt="">` : `<span class="ext">${esc((/\.([a-z0-9]+)$/i.exec(f.path)?.[1] || "file").slice(0, 4))}</span>`}</div>`;

/** The one thing worth doing next in this job. */
function next(id, w) {
  const job = state.print.printers.find((p) => p.job?.workspace === id && p.state === "printing");
  const waiting = state.print.queue.filter((q) => q.workspace === id);
  if (job) return { icon: "printer", title: `${job.job.name || "A plate"} is printing on the ${job.name}`, text: `${Math.round(job.job.percent ?? 0)}% done${job.job.minutes_left != null ? `, about ${Math.round(job.job.minutes_left)} minutes left` : ""}.`, go: ["Watch the print", "print"] };
  if (waiting.length) return { icon: "printer", title: `${plural(waiting.length, "plate")} waiting to print`, text: "Nothing is sent to a printer until you say the bed is clear.", go: ["Open the queue", "print"] };
  if (w.plates.length) return { icon: "printer", title: "Sliced and ready to print", text: `${plural(w.plates.length, "plate")} in this workspace. Ask Claude to add them to the print queue.`, go: ["See the plates", "slice"] };
  if (w.designs.length) return { icon: "layers", title: "Ready to slice", text: "Ask Claude to slice this workspace for your printer and filament.", go: ["Open the designs", "design"] };
  if (w.sources.length) return { icon: "pen", title: "Files are in. Slice them, or design around them", text: "Ask Claude to slice a file as it is, or to design a part that fits it.", go: ["Find more models", "find"] };
  return { icon: "search", title: "Start by finding a model", text: "Search the model sites, or add your own files.", go: ["Find a model", "find"] };
}

export function showOverview(el, id) {
  let dragDepth = 0;
  const upload = async (files) => {
    for (const f of files) {
      toast(`Uploading ${f.name}…`);
      try { const r = await api(`workspace/api/w/${id}/upload?filename=${encodeURIComponent(f.name)}`, { body: f, raw: true }); if (r.existing) toast(`${f.name} was already here, so it wasn't copied again.`); }
      catch (e) { toast(`${f.name}: ${e.message}`); await state.refreshWorkspace(); return; }
    }
    if (files.length) toast(files.length === 1 ? "File added." : `${files.length} files added.`);
    await state.refreshWorkspace(); state.loadWorkspaces(true);
  };
  const rename = (w) => {
    const d = document.createElement("dialog"); d.className = "sheet";
    d.innerHTML = `<form method="dialog"><h2>Rename workspace</h2>
      <label for="rnName">Name</label><input class="field" id="rnName" maxlength="80" required autocomplete="off">
      <label for="rnNotes">Notes</label><input class="field" id="rnNotes" maxlength="400" autocomplete="off">
      <p class="error small" id="rnErr" style="margin-top:8px"></p>
      <div class="row"><button class="btn ghost" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Save</button></div></form>`;
    document.body.append(d); $("#rnName", d).value = w.name; $("#rnNotes", d).value = w.notes || ""; d.showModal();
    d.addEventListener("close", () => d.remove());
    $("form", d).addEventListener("submit", async (e) => {
      if (e.submitter?.value !== "ok") return;
      e.preventDefault();
      try { await api(`workspace/api/w/${id}/rename`, { body: { name: $("#rnName", d).value, notes: $("#rnNotes", d).value } }); d.close(); await state.refreshWorkspace(); state.loadWorkspaces(true); }
      catch (err) { $("#rnErr", d).textContent = err.message; }
    });
  };
  const remove = async (path) => {
    if (!confirm(`Delete ${base(path)} from this workspace?`)) return;
    try { await api(`workspace/api/w/${id}/remove`, { body: { path } }); toast("Deleted."); } catch (e) { toast(e.message); }
    await state.refreshWorkspace(); state.loadWorkspaces(true);
  };

  // The Find card lists four files until asked for all of them.
  let allFiles = false;
  const paint = () => {
    if (state.open.id !== id) return;
    const w = state.open.data;
    if (!w) {
      el.innerHTML = state.open.error ? `<div class="empty"><h2>This workspace can't be opened</h2><p>${esc(state.open.error)}</p><p style="margin-top:12px"><a class="btn" href="#/">All workspaces</a></p></div>`
        : `<div class="sk" style="height:34px;width:40%"></div><div class="sk" style="height:76px;margin-top:20px"></div><div class="grid pipe" style="margin-top:16px">${'<div class="sk" style="height:180px"></div>'.repeat(4)}</div>`;
      return;
    }
    document.title = `${w.name} · 3D Studio`;
    const n = next(id, w), link = (step) => `#/w/${id}/${step}`;
    const mine = state.print.queue.filter((q) => q.workspace === id), job = state.print.printers.find((p) => p.job?.workspace === id && p.state === "printing");
    const more = (list, max, step, what) => list.length > max ? `<a class="link small" href="${link(step)}">All ${list.length} ${what}</a>` : "";
    const card = (num, title, done, count, body, foot) => `<section class="card"><div class="hd"><span class="n${done ? "" : " todo"}">${done ? icon("check") : num}</span><h3>${title}</h3><span class="grow"></span><span class="muted small">${count}</span></div>${body}<div class="foot">${foot}</div></section>`;
    const none = (text) => `<p class="muted small" style="margin-top:8px">${text}</p>`;

    el.innerHTML = `
      <div class="head"><div class="grow"><h1>${esc(w.name)}</h1>${w.notes ? `<p>${esc(w.notes)}</p>` : ""}</div>
        <label class="btn" title="Add files from your computer">${icon("up")}Add files<input type="file" id="pick" multiple hidden></label><button class="btn ghost" id="rename">Rename</button></div>
      <div class="card nextup"><div class="ico">${icon(n.icon)}</div><div class="grow"><b>${esc(n.title)}</b><div class="small soft">${esc(n.text)}</div></div>
        <a class="btn primary" href="${link(n.go[1])}">${esc(n.go[0])} ${icon("arrow")}</a></div>
      <div class="grid pipe">
        ${card(1, "Find", w.sources.length, w.sources.length ? plural(w.sources.length, "file") : "", w.sources.length ? `<div class="list">${(allFiles ? w.sources : w.sources.slice(0, 4)).map((f) => `<div class="item">${thumb(id, f)}<div class="grow"><b title="${esc(base(f.path))}">${esc(base(f.path))}</b><span class="small muted">${esc([from(f), size(f.size)].filter(Boolean).join(" · "))}</span></div>
            <a class="btn ghost sm" href="${esc(wsFile(id, f.path))}" title="Download" aria-label="Download ${esc(base(f.path))}">${icon("down")}</a><button class="btn ghost sm" data-del="${esc(f.path)}" title="Delete" aria-label="Delete ${esc(base(f.path))}">${icon("trash")}</button></div>`).join("")}</div>` : none("Models and files you bring in show here."),
          `<a class="link small" href="${link("find")}">${w.sources.length ? "Find more models" : "Find a model"}</a> ${w.sources.length > 4 ? `<button class="link small" id="allFiles">${allFiles ? "Show fewer" : `All ${w.sources.length} files`}</button>` : ""}`)}
        ${card(2, "Design", w.designs.length, w.designs.length ? plural(w.designs.length, "design") : "", w.designs.length ? `<div class="list">${w.designs.slice(0, 4).map((d) => `<a class="item" href="${link("design")}/${encodeURIComponent(d.name)}"><div class="thumb">${d.render ? `<img loading="lazy" src="${esc(wsFile(id, d.render, true))}&v=${encodeURIComponent(d.modified)}" alt="">` : icon("pen")}</div><div class="grow"><b>${esc(d.name)}</b><span class="small muted">Built ${esc(ago(d.modified))}</span></div></a>`).join("")}</div>` : none("Parts Claude designs or changes for this job show here."),
          w.designs.length ? `<a class="link small" href="${link("design")}">Open the designs</a>` : "")}
        ${card(3, "Slice", w.plates.length, w.plates.length ? plural(w.plates.length, "plate") : "", w.plates.length ? `<div class="list">${w.plates.slice(0, 4).map((f) => `<div class="item"><div class="thumb">${icon("layers")}</div><div class="grow"><b title="${esc(base(f.path))}">${esc(base(f.path))}</b><span class="small muted">${esc([size(f.size), ago(f.modified)].join(" · "))}</span></div></div>`).join("")}</div>` : none("Sliced plates, checked and ready to print, show here."),
          w.plates.length ? `<a class="link small" href="${link("slice")}">See the plates</a>` : "")}
        ${card(4, "Print", false, job ? '<span class="chip accent">Printing</span>' : mine.length ? `${mine.length} waiting` : "", job ? `<div style="margin:10px 0 4px" class="row"><b class="grow">${esc(job.job.name || "Plate")} on ${esc(job.name)}</b><span class="small muted">${Math.round(job.job.percent ?? 0)}%</span></div><div class="bar"><i style="width:${Math.round(job.job.percent ?? 0)}%"></i></div>`
            : mine.length ? `<div class="list">${mine.slice(0, 3).map((q) => `<div class="item"><div class="grow"><b>${esc(q.name)}</b><span class="small muted">${esc(q.printer || "")}</span></div></div>`).join("")}</div>`
            : none(state.print.available === false ? "The printers aren't connected to this page yet." : "Nothing from this job is printing or waiting."),
          `<a class="link small" href="${link("print")}">Open the queue</a>`)}
      </div>
      ${w.log?.length ? `<section class="card pad log" style="margin-top:16px"><h3 style="margin-bottom:6px">What happened</h3><div class="list">${[...w.log].reverse().slice(0, 12).map((e) =>
        `<div class="item"><time>${esc(clock(e.time))}</time><span class="chip">${esc(APP[e.app] || e.app)}</span><span class="grow">${{ add: "Added", replace: "Updated", remove: "Removed" }[e.action] || esc(e.action)} <span class="soft">${esc(e.path)}</span></span></div>`).join("")}</div></section>` : ""}
      <div class="dropzone" id="drop" hidden><div>${icon("up")}<div>Drop to add to this workspace</div></div></div>`;
    $("#pick", el).onchange = (e) => upload([...e.target.files]);
    $("#rename", el).onclick = () => rename(w);
    const all = $("#allFiles", el); if (all) all.onclick = () => { allFiles = !allFiles; paint(); };
    $$("[data-del]", el).forEach((b) => b.onclick = () => remove(b.dataset.del));
  };

  // Dropping files anywhere on the page adds them.
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  const over = (e) => { if (hasFiles(e)) e.preventDefault(); };
  const enter = (e) => { if (hasFiles(e)) { dragDepth++; const d = $("#drop", el); if (d) d.hidden = false; } };
  const leaveDrag = () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) { const d = $("#drop", el); if (d) d.hidden = true; } };
  const drop = (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth = 0; const d = $("#drop", el); if (d) d.hidden = true; upload([...e.dataTransfer.files]); };
  addEventListener("dragover", over); addEventListener("dragenter", enter); addEventListener("dragleave", leaveDrag); addEventListener("drop", drop);

  paint();
  state.refreshWorkspace();
  const stop = state.watch(paint);
  return () => { stop(); removeEventListener("dragover", over); removeEventListener("dragenter", enter); removeEventListener("dragleave", leaveDrag); removeEventListener("drop", drop); };
}
