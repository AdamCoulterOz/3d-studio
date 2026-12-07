// A sliced plate's preview: the lines it will print, in 3D, with the printer, filaments and settings it was sliced for.
// Everything is read in the browser from the plate file in the workspace's slice/ folder (a .gcode.3mf is a zip):
// the G-code gives the lines, slice_info.config the filaments and totals, project_settings.config the settings.

import { $, $$, esc, icon, duration, api, wsFile, fillWindow } from "../lib.js";
import * as state from "../state.js";
import { entries, read, readText } from "../lib/zip.js";
import { KINDS } from "../lib/gcode.js";
import { start } from "../lib/toolpath.js";

// By line type: walls warm, infill red and purple, skins blue, supports green, the tower yellow-green.
const KIND_COLOURS = ["#f2994a", "#f2c94c", "#c0483f", "#9b59b6", "#5aa9e6", "#3f62d8", "#2ecc71", "#12876f", "#c5d86d", "#1abc9c", "#8a8a83"];
const SUPPORT = [6, 7], TOWER = 8;
const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const stem = (p) => base(p).replace(/(\.gcode)?\.[a-z0-9]+$/i, "");

/** slice_info.config: each plate's totals and the filaments it uses. */
export function sliceInfo(xml) {
  const doc = new DOMParser().parseFromString(xml, "application/xml"), plates = [];
  for (const plate of doc.querySelectorAll("config > plate")) {
    const meta = {}; for (const m of plate.querySelectorAll(":scope > metadata")) meta[m.getAttribute("key")] = m.getAttribute("value");
    const filaments = [...plate.querySelectorAll(":scope > filament")].map((f) => ({ id: +f.getAttribute("id"), type: f.getAttribute("type") || "", colour: f.getAttribute("color") || "", grams: +f.getAttribute("used_g") || 0, metres: +f.getAttribute("used_m") || 0 }));
    plates.push({ index: +meta.index || plates.length + 1, seconds: +meta.prediction || 0, grams: +meta.weight || 0, supports: meta.support_used === "true", nozzle: meta.nozzle_diameters || "", filaments });
  }
  return plates;
}

// One value for a setting that the file keeps per filament or per nozzle.
const first = (v) => Array.isArray(v) ? v[0] : v;
const said = (v) => Array.isArray(v) ? ([...new Set(v)].length === 1 ? String(v[0]) : v.join(", ")) : String(v ?? "");
const yes = (v) => first(v) === "1" || first(v) === 1 || first(v) === true || first(v) === "true";
const words = (key) => { const t = key.replace(/_/g, " "); return t[0].toUpperCase() + t.slice(1); };

/** The settings worth reading first, as [label, value] rows in groups. */
export function mainSettings(s, plate) {
  const row = (label, key, unit = "") => { const v = s[key]; return v == null || said(v) === "" ? null : [label, said(v) + unit]; };
  const supports = yes(s.enable_support);
  return [
    ["Printer", [
      ["Printer", said(s.printer_settings_id || s.printer_model || "")],
      (plate?.nozzle || s.nozzle_diameter) ? ["Nozzle", said(plate?.nozzle || s.nozzle_diameter) + " mm"] : null,
      row("Build plate", "curr_bed_type"),
    ]],
    ["Process", [
      ["Preset", said(s.print_settings_id || s.default_print_profile || "")],
      row("Layer height", "layer_height", " mm"), row("First layer", "initial_layer_print_height", " mm"),
      row("Walls", "wall_loops"), row("Top layers", "top_shell_layers"), row("Bottom layers", "bottom_shell_layers"),
      s.sparse_infill_density != null ? ["Infill", [said(s.sparse_infill_density), said(s.sparse_infill_pattern ?? "")].filter(Boolean).join(" ")] : null,
      row("Seam", "seam_position"), row("Brim", "brim_type"),
      ["Supports", supports ? [said(s.support_type ?? "on"), s.support_threshold_angle != null ? `from ${said(s.support_threshold_angle)}°` : ""].filter(Boolean).join(", ") : "Off"],
      ["Prime tower", yes(s.enable_prime_tower) ? "On" : "Off"],
      yes(s.spiral_mode) ? ["Spiral vase", "On"] : null,
      s.print_sequence && said(s.print_sequence) !== "by layer" ? ["Print order", said(s.print_sequence)] : null,
    ]],
  ].map(([title, rows]) => [title, rows.filter((r) => r && r[1] !== "")]);
}

/** The settings changed from their presets, as the slicer lists them: [setting, value]. */
export function changedSettings(s) {
  const keys = new Set();
  for (const part of Array.isArray(s.different_settings_to_system) ? s.different_settings_to_system : []) for (const key of String(part).split(";")) if (key.trim()) keys.add(key.trim());
  return [...keys].filter((key) => s[key] != null).map((key) => [key, said(s[key])]);
}

export function showPreview(el, id, path) {
  let alive = true, view = null, worker = null, data = null, top = 0, single = false, byKind = false;
  let off = new Set(), offTools = new Set(), panel = { show: false, settings: false };
  let info = null, settings = null, plateNo = 1, gcodeNames = [], file = null, failed = "";
  const back = `#/w/${id}/slice`;

  el.innerHTML = `<div class="stage3d" id="pStage">
      <canvas class="paths" id="pCanvas" aria-label="The sliced plate in 3D"></canvas>
      <div class="empty" id="pEmpty"><div><div class="sk" style="width:220px;height:10px;margin:0 auto 12px"></div><p id="pSay">Opening the plate…</p></div></div>
      <div class="float tl"><div class="fbtns" style="justify-content:flex-start"><a class="btn fbtn" href="${back}" title="Back to the plates">${icon("left")}<span class="name">${esc(stem(path))}</span></a>
        <button class="btn fbtn" id="pShowBtn" aria-expanded="false" aria-controls="pShow" hidden>Show${icon("chev")}</button></div><div class="card pop pad" id="pShow" hidden></div></div>
      <div class="float tr"><div class="fbtns"><button class="btn fbtn" id="pSetBtn" aria-expanded="false" aria-controls="pSet" hidden>Settings${icon("chev")}</button></div><div class="card pop pad wide" id="pSet" hidden></div></div>
      <div class="float bc" id="pBar" hidden><div class="readout" id="pRead"></div>
        <div class="toolbar layers"><button class="btn sm" id="pDown" title="One layer down" aria-label="One layer down">−</button><input type="range" id="pLayer" min="1" max="1" value="1" aria-label="Layer"><button class="btn sm" id="pUp" title="One layer up" aria-label="One layer up">+</button></div>
        <div class="toolbar" role="toolbar" aria-label="Preview"><button class="btn sm" id="pHome" title="Back to the starting view">Reset</button><button class="btn sm" id="pAbove" title="Look straight down at the plate">Top</button>
          <span class="seg"><button class="btn sm" id="pByTool" aria-pressed="true" title="Colour each line by the filament that prints it">Filament</button><button class="btn sm" id="pByKind" aria-pressed="false" title="Colour each line by what it is: wall, infill, support…">Line type</button></span>
          <button class="btn sm" id="pSingle" aria-pressed="false" title="Show only the chosen layer">One layer</button></div></div></div>`;
  const stage = $("#pStage", el), unfill = fillWindow(stage);
  const say = (text, error) => { $("#pEmpty", el).hidden = false; $("#pEmpty", el).innerHTML = `<div><p class="${error ? "error" : ""}">${esc(text)}</p>${error ? `<p style="margin-top:10px"><a class="btn" href="${back}">Back to the plates</a></p>` : ""}</div>`; };
  const fail = (text) => { failed = text; say(text, true); };

  // ---------- what shows ----------
  const present = () => KINDS.map((_, k) => (data?.kinds[k] || 0) > 0);
  const filament = (tool) => info?.filaments.find((f) => f.id === tool + 1);
  const toolColour = (tool) => filament(tool)?.colour || (Array.isArray(settings?.filament_colour) ? settings.filament_colour[tool] : "") || "#8a8a83";
  const apply = () => {
    if (!view || !data) return;
    view.show({ kinds: KINDS.map((_, k) => !off.has(k)), tools: Array.from({ length: 32 }, (_, t) => !offTools.has(t)), byKind });
    const layer = data.layers[top - 1], next = data.layers[top], end = next ? next.first : data.count, from = single ? layer.first : 0;
    view.range(from, end - from);
    $("#pRead", el).innerHTML = `<span class="chip accent"><b>Layer ${top}</b> of ${data.layers.length}</span><span class="chip">${(+layer.z).toFixed(2)} mm</span>`;
    $("#pLayer", el).value = top;
    $("#pByTool", el).setAttribute("aria-pressed", !byKind); $("#pByKind", el).setAttribute("aria-pressed", byKind); $("#pSingle", el).setAttribute("aria-pressed", single);
  };
  const swatch = (hex) => `<i class="sw" style="background:${esc(hex)}"></i>`;
  const paintShow = () => {
    const has = present(), row = (key, label, colour, on, note = "") => `<label class="showrow"><input type="checkbox" data-k="${key}"${on ? " checked" : ""}>${colour ? swatch(colour) : ""}<span class="grow">${esc(label)}</span>${note ? `<span class="small muted">${esc(note)}</span>` : ""}</label>`;
    const tools = data.tools.map((t) => { const f = filament(t); return row(`t${t}`, `Filament ${t + 1}${f?.type ? " · " + f.type : ""}`, toolColour(t), !offTools.has(t), f?.grams ? `${f.grams.toFixed(1)} g` : ""); });
    const kinds = KINDS.map((name, k) => has[k] ? row(`k${k}`, name, byKind ? KIND_COLOURS[k] : "", !off.has(k)) : "").join("");
    $("#pShow", el).innerHTML = `<div class="label">Filaments</div>${tools.join("")}<div class="label" style="margin-top:12px">Line types</div>${kinds}
      ${!SUPPORT.some((k) => has[k]) ? '<p class="small muted" style="margin-top:8px">This plate has no supports.</p>' : ""}${!has[TOWER] ? '<p class="small muted">This plate has no prime tower.</p>' : ""}`;
    for (const box of $$("#pShow input", el)) box.onchange = () => {
      const set = box.dataset.k[0] === "t" ? offTools : off, n = +box.dataset.k.slice(1);
      if (box.checked) set.delete(n); else set.add(n);
      apply();
    };
  };
  const paintSettings = () => {
    const table = (rows) => `<dl class="set">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`;
    const totals = [info?.seconds ? ["Print time", duration(info.seconds / 60)] : null, info?.grams ? ["Filament", `${info.grams.toFixed(1)} g`] : null, data ? ["Layers", String(data.layers.length)] : null].filter(Boolean);
    const filaments = (info?.filaments || []).map((f) => {
      const i = f.id - 1, pick = (key) => Array.isArray(settings?.[key]) ? settings[key][i] : null, temp = pick("nozzle_temperature");
      return `<div class="fil">${swatch(f.colour || toolColour(i))}<div class="grow"><b>${esc(pick("filament_settings_id") || `Filament ${f.id}`)}</b><div class="small muted">${esc([f.type, f.grams ? `${f.grams.toFixed(1)} g` : "", f.metres ? `${f.metres.toFixed(2)} m` : "", temp ? `${temp} °C` : ""].filter(Boolean).join(" · "))}</div></div></div>`;
    }).join("");
    const groups = settings ? mainSettings(settings, info) : [], changed = settings ? changedSettings(settings) : [];
    const all = settings ? Object.keys(settings).sort().map((k) => [k, said(settings[k])]).filter(([, v]) => v !== "" && v.length < 400) : [];
    $("#pSet", el).innerHTML = `<h3 style="overflow-wrap:anywhere">${esc(stem(path))}</h3>
      ${gcodeNames.length > 1 ? `<div class="row" style="margin-top:8px;gap:6px">${gcodeNames.map((n) => { const no = parseInt(n.slice(15), 10); return `<button class="btn sm" data-plate="${no}" aria-pressed="${no === plateNo}">Plate ${no}</button>`; }).join("")}</div>` : ""}${totals.length ? table(totals) : ""}
      ${filaments ? `<div class="label" style="margin-top:14px">Filaments</div>${filaments}` : ""}
      ${groups.map(([title, rows]) => rows.length ? `<div class="label" style="margin-top:14px">${esc(title)}</div>${table(rows)}` : "").join("")}
      ${changed.length ? `<div class="label" style="margin-top:14px">Changed from the presets</div>${table(changed.map(([k, v]) => [words(k), v]))}` : ""}
      ${all.length ? `<details style="margin-top:14px"><summary class="small">All ${all.length} settings</summary><input class="field" id="pFind" type="search" placeholder="Find a setting" style="margin:8px 0"><div id="pAll">${table(all.map(([k, v]) => [words(k), v]))}</div></details>` : ""}
      ${!settings && !info ? '<p class="small muted" style="margin-top:8px">This file holds the print moves only, with no record of its settings.</p>' : ""}
      <p style="margin-top:14px"><a class="btn sm" href="${esc(wsFile(id, path))}">${icon("down")}Download the plate</a></p>`;
    for (const b of $$("[data-plate]", el)) b.onclick = () => { if (+b.dataset.plate !== plateNo) openPlate(+b.dataset.plate).catch((e) => fail(e.message)); };
    const find = $("#pFind", el);
    if (find) find.oninput = () => { const q = find.value.trim().toLowerCase(), cells = $$("#pAll dt", el); for (const dt of cells) { const hit = !q || dt.textContent.toLowerCase().includes(q) || dt.nextElementSibling.textContent.toLowerCase().includes(q); dt.hidden = dt.nextElementSibling.hidden = !hit; } };
  };
  const panels = () => {
    const set = (btn, box, open) => { $(btn, el).setAttribute("aria-expanded", open); $(box, el).hidden = !open; };
    set("#pShowBtn", "#pShow", panel.show); set("#pSetBtn", "#pSet", panel.settings);
  };
  const narrow = () => stage.clientWidth < 700;
  $("#pShowBtn", el).onclick = () => { panel.show = !panel.show; if (panel.show && narrow()) panel.settings = false; panels(); };
  $("#pSetBtn", el).onclick = () => { panel.settings = !panel.settings; if (panel.settings && narrow()) panel.show = false; panels(); };
  const keys = (e) => {
    if (e.key === "Escape" && (panel.show || panel.settings)) { panel = { show: false, settings: false }; panels(); }
    else if (data && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); step(e.key === "ArrowUp" ? 1 : -1); }
  };
  addEventListener("keydown", keys);
  const step = (by) => { if (!data) return; top = Math.max(1, Math.min(data.layers.length, top + by)); apply(); };
  $("#pLayer", el).oninput = () => { top = +$("#pLayer", el).value; apply(); };
  $("#pDown", el).onclick = () => step(-1); $("#pUp", el).onclick = () => step(1);
  $("#pHome", el).onclick = () => view?.home(); $("#pAbove", el).onclick = () => view?.above();
  $("#pByTool", el).onclick = () => { byKind = false; apply(); paintShow(); }; $("#pByKind", el).onclick = () => { byKind = true; apply(); paintShow(); };
  $("#pSingle", el).onclick = () => { single = !single; apply(); };

  // ---------- reading the file ----------
  const parseLines = (bytes) => new Promise((ok, no) => {
    worker?.terminate();   // a plate picked while another is still being read replaces it
    worker = new Worker(new URL("../lib/gcode-worker.js", import.meta.url), { type: "module" });
    worker.onmessage = (e) => e.data.ok ? ok(e.data) : no(new Error(e.data.message));
    worker.onerror = () => no(new Error("The plate's print moves couldn't be read."));
    const copy = bytes.buffer.byteLength === bytes.byteLength ? bytes.buffer : bytes.slice().buffer;
    worker.postMessage(copy, [copy]);
  });
  let opening = 0;
  const openPlate = async (number) => {
    const mine = ++opening, current = () => alive && mine === opening;   // only the latest pick is shown
    plateNo = number;
    const zipped = file.zip?.get(`Metadata/plate_${number}.gcode`);
    say("Reading the print moves…");
    const bytes = zipped ? await read(file.buffer, zipped) : new Uint8Array(file.buffer);
    if (!current()) return;
    const parsed = await parseLines(bytes).catch((e) => { if (current()) throw e; });
    if (!current()) return;
    worker?.terminate(); worker = null;
    if (!parsed.count || !parsed.layers.length) return fail("This plate has no print moves this page can read.");
    data = parsed; info = file.plates.find((p) => p.index === number) || (file.plates.length === 1 ? file.plates[0] : null);
    view ??= start($("#pCanvas", el));
    const area = Array.isArray(settings?.printable_area) ? settings.printable_area.map((p) => String(p).split("x").map(Number)) : [];
    const width = Math.max(0, ...area.map((p) => p[0] || 0)), depth = Math.max(0, ...area.map((p) => p[1] || 0));
    if (width > 0 && depth > 0) view.bed(width, depth);
    view.lines(data.buffer, data.count);
    view.colours({ tools: Array.from({ length: 32 }, (_, t) => toolColour(t)), kinds: KIND_COLOURS });
    view.frame(data.box, Math.max(...data.layers.map((layer) => layer.z)));   // printed object by object, the last layer is not the highest
    top = data.layers.length; off = new Set(); offTools = new Set();
    $("#pLayer", el).max = data.layers.length;
    $("#pEmpty", el).hidden = true; for (const sel of ["#pBar", "#pShowBtn", "#pSetBtn"]) $(sel, el).hidden = false;
    document.title = `${stem(path)} · ${state.open.data?.name || "Slice"} · 3D Studio`;
    paintShow(); paintSettings(); panels(); apply();
  };
  (async () => {
    try {
      const res = await fetch(wsFile(id, path), { credentials: "same-origin", cache: "no-store" });
      if (res.status === 401) { await api(`workspace/api/w/${id}`); throw new Error("You need to sign in again."); }   // api() sends the browser to sign in
      if (!res.ok) throw new Error(res.status === 404 ? "That plate isn't in this workspace any more." : "The plate couldn't be downloaded.");
      say("Downloading the plate…");
      const buffer = await res.arrayBuffer();
      if (!alive) return;
      file = { buffer, zip: null, plates: [] };
      if (!/\.gcode$/i.test(path)) {
        file.zip = entries(buffer);
        gcodeNames = [...file.zip.keys()].filter((n) => /^Metadata\/plate_\d+\.gcode$/.test(n)).sort((a, b) => parseInt(a.slice(15), 10) - parseInt(b.slice(15), 10));
        if (!gcodeNames.length) throw new Error("This file isn't sliced: it has no print moves in it.");
        const [infoXml, settingsJson] = await Promise.all(["Metadata/slice_info.config", "Metadata/project_settings.config"].map((n) => file.zip.has(n) ? readText(buffer, file.zip.get(n)).catch(() => "") : ""));
        try { file.plates = infoXml ? sliceInfo(infoXml) : []; } catch { file.plates = []; }
        try { settings = settingsJson ? JSON.parse(settingsJson) : null; } catch { settings = null; }
      }
      if (!alive) return;
      await openPlate(gcodeNames.length ? parseInt(gcodeNames[0].slice(15), 10) : 1);
    } catch (e) { if (alive && !failed) fail(e.message || "The plate couldn't be opened."); }
  })();

  return () => { alive = false; worker?.terminate(); view?.stop(); unfill(); removeEventListener("keydown", keys); };
}
