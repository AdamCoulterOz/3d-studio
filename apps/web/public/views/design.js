// The Design step: this workspace's designs in 3D, as last built, updating live
// while Claude rebuilds them. The 3D view fills the screen below the step bar; the
// list of designs, the checks and the rendered views open from buttons floating on it.
// The 3D view is Google's <model-viewer>, loaded from its CDN the first time this screen opens.

import { $, $$, esc, icon, clock, ago, api, wsFile } from "../lib.js";
import * as state from "../state.js";
import { openViewer } from "./photos.js";

let viewerScript = null;
function loadViewer() {
  viewerScript ??= new Promise((ok, fail) => {
    const s = document.createElement("script"); s.type = "module";
    s.src = "https://ajax.googleapis.com/ajax/libs/model-viewer/4.4.0/model-viewer.min.js";
    s.onload = ok; s.onerror = () => { viewerScript = null; s.remove(); fail(new Error("The 3D viewer couldn't be loaded.")); };
    document.head.append(s);
  });
  return viewerScript;
}

// A build passes only when its geometry is valid and no check reported a problem.
function status(d) {
  const probs = Array.isArray(d.problems) ? d.problems.length : 0;
  if (d.valid === false || probs) return "fail";
  return d.valid === true ? "pass" : "none";
}
const problemText = (p) => typeof p === "string" ? p : p?.message || JSON.stringify(p);

// The model is in millimetres with Y up: CAD X is its X, CAD Z its Y and CAD Y its -Z.
// A camera orbit is "<turn about the model> <angle down from the top>".
const FACES = [["top", "Top", "0deg 0deg"], ["bottom", "Bottom", "0deg 180deg"], ["front", "Front", "0deg 90deg"], ["back", "Back", "180deg 90deg"], ["left", "Left", "-90deg 90deg"], ["right", "Right", "90deg 90deg"]];
const HOME = "35deg 60deg auto";
const mm = (v) => (Math.abs(v) < 0.005 ? 0 : v).toFixed(2);

/** The nearest point on the piece a-b to p, as [x, y, z]. */
function onPiece(p, e) {
  const dx = e[3] - e[0], dy = e[4] - e[1], dz = e[5] - e[2], len = dx * dx + dy * dy + dz * dz;
  const t = len ? Math.max(0, Math.min(1, ((p[0] - e[0]) * dx + (p[1] - e[1]) * dy + (p[2] - e[2]) * dz) / len)) : 0;
  return [e[0] + t * dx, e[1] + t * dy, e[2] + t * dz];
}
const gap2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

export function showDesign(el, id, wanted) {
  let designs = null, tags = {}, error = null, current = null, showEdges = true, alive = true, timer = null, events = null;
  let panel = { list: false, side: "" };            // which floating panels are open
  let measuring = false, snap = null, snapKey = "", from = null, to = null, drag = null, frame = 0;
  const base = `model/api/w/${id}`;

  el.innerHTML = `<div class="stage3d" id="dStage">
      <model-viewer id="mv" camera-controls touch-action="none" interaction-prompt="none" shadow-intensity="1" shadow-softness="0.8" exposure="1"
          environment-image="legacy" camera-orbit="${HOME}" min-camera-orbit="auto 0deg auto" max-camera-orbit="Infinity 180deg auto" min-field-of-view="0.2deg" alt="The design in 3D">
        <span class="dot" slot="hotspot-from" data-position="0 0 0" hidden></span><span class="dot" slot="hotspot-to" data-position="0 0 0" hidden></span>
        <span class="dot hover" slot="hotspot-hover" data-position="0 0 0" hidden></span></model-viewer>
      <svg class="rule" id="dRule" aria-hidden="true"><line id="dLine"/></svg><div class="rule-label" id="dLabel" hidden></div>
      <div class="empty" id="dEmpty" hidden></div>
      <div class="float tl"><button class="btn fbtn" id="dPick" aria-expanded="false" aria-controls="dList" hidden></button><div class="card pop designs" id="dList" hidden></div></div>
      <div class="float tr"><div class="fbtns"><button class="btn fbtn" id="dChecksBtn" aria-expanded="false" aria-controls="dChecks" hidden></button><button class="btn fbtn" id="dViewsBtn" aria-expanded="false" aria-controls="dViews" hidden>Views${icon("chev")}</button></div>
        <div class="card pop pad" id="dChecks" hidden></div><div class="card pop pad" id="dViews" hidden></div></div>
      <div class="float bc" id="dBar" hidden><div class="readout" id="dRead"></div>
        <div class="toolbar" role="toolbar" aria-label="3D view"><button class="btn sm" id="dReset" title="Back to the starting view">Reset</button><span class="seg">${FACES.map(([k, label]) => `<button class="btn sm" data-face="${k}" title="Look straight at the ${label.toLowerCase()}, with no perspective">${label}</button>`).join("")}</span>
          <button class="btn sm" id="dEdges" aria-pressed="true" title="Show or hide edge lines">Edges</button><button class="btn sm" id="dMeasure" aria-pressed="false" title="Measure between two points">Measure</button></div></div></div>`;
  // Lighting: the "legacy" environment lights from above and one side, so the top, the sides and the insides of
  // pockets get different shades. The even "neutral" one made a one-colour part look flat.
  const mv = $("#mv", el), stage = $("#dStage", el);

  // The view fills the window between the bars: under the top bar and the step bar, or above the step bar on a phone, where it sits at the bottom.
  const fit = () => {
    const top = $(".top")?.getBoundingClientRect(), steps = $(".steps"), bar = steps && !steps.hidden ? steps.getBoundingClientRect() : null;
    const below = bar && getComputedStyle(steps).position === "fixed";
    stage.style.top = Math.max(0, Math.round(Math.max(top ? top.bottom : 0, bar && !below ? bar.bottom : 0))) + "px";
    stage.style.bottom = (below ? Math.round(innerHeight - bar.top) : 0) + "px";
  };
  fit(); addEventListener("resize", fit);
  const sizes = new ResizeObserver(fit); for (const bar of $$(".top, .steps")) sizes.observe(bar);

  // The server gives each model an "edges" material. Hiding edges makes it clear.
  const applyEdges = async () => {
    const m = mv.model?.materials?.find((x) => x.name === "edges"); if (!m) return;
    try { await m.ensureLoaded?.(); } catch { return; }
    m.setAlphaMode(showEdges ? "OPAQUE" : "BLEND");
    m.pbrMetallicRoughness.setBaseColorFactor([0.004, 0.012, 0.016, showEdges ? 1 : 0]);
  };
  mv.addEventListener("load", applyEdges);

  // ---------- views ----------
  // A straight-on view has no perspective. The viewer has no such camera, so this is the next best thing:
  // a very narrow lens from far away, at the distance that fits that side of the model in the window.
  const FLAT = 1;   // degrees
  const look = (face) => {
    for (const b of $$("[data-face]", el)) b.setAttribute("aria-pressed", b.dataset.face === face?.[0]);
    mv.cameraTarget = "auto auto auto";
    if (!face) { mv.maxCameraOrbit = "Infinity 180deg auto"; mv.fieldOfView = "auto"; mv.cameraOrbit = HOME; return; }
    const size = mv.getDimensions(), flat = face[0] === "top" || face[0] === "bottom", side = face[0] === "left" || face[0] === "right";
    const wide = side ? size.z : size.x, tall = flat ? size.z : size.y;
    const fits = 1.35 * Math.max(tall, wide * mv.clientHeight / Math.max(1, mv.clientWidth), 1e-6);   // how much of the model's height the window shows
    const far = fits / (2 * Math.tan(FLAT * Math.PI / 360));
    mv.maxCameraOrbit = `Infinity 180deg ${far * 4}m`;   // the viewer keeps the camera within this, so it has to grow first
    mv.fieldOfView = `${FLAT}deg`; mv.cameraOrbit = `${face[2]} ${far}m`;
  };
  $("#dReset", el).onclick = () => look(null);
  for (const b of $$("[data-face]", el)) b.onclick = () => look(FACES.find((f) => f[0] === b.dataset.face));
  // Turning the model by hand leaves the straight-on view.
  mv.addEventListener("camera-change", (e) => { if (e.detail?.source === "user-interaction") for (const b of $$("[data-face]", el)) b.setAttribute("aria-pressed", "false"); });
  $("#dEdges", el).onclick = () => { showEdges = !showEdges; $("#dEdges", el).setAttribute("aria-pressed", showEdges); applyEdges(); };

  // ---------- measuring ----------
  // A press on the model picks the nearest corner, else the nearest edge, else the face under the pointer.
  const spot = (name) => $(`[slot="hotspot-${name}"]`, el);
  const place = (name, at) => { const s = spot(name); s.hidden = !at; if (at) { s.dataset.kind = at.kind; mv.updateHotspot({ name: `hotspot-${name}`, position: at.p.join(" ") }); } };
  const pick = (x, y) => {
    const hit = mv.positionAndNormalFromPoint(x, y); if (!hit) return null;
    const p = [hit.position.x, hit.position.y, hit.position.z];
    // How much of the model one pixel covers, from two points the same distance from the camera as the model's centre.
    const orbit = mv.getCameraOrbit(), px = 2 * orbit.radius * Math.tan(mv.getFieldOfView() * Math.PI / 360) / Math.max(1, mv.clientHeight);
    let best = null, near = (16 * px) ** 2;
    for (const v of snap?.vertices || []) { const d = gap2(p, v); if (d < near) { near = d; best = v; } }
    if (best) return { p: best, kind: "corner" };
    near = (10 * px) ** 2;
    for (const e of snap?.edges || []) { const q = onPiece(p, e), d = gap2(p, q); if (d < near) { near = d; best = q; } }
    return best ? { p: best, kind: "edge" } : { p, kind: "face" };
  };
  const readout = () => {
    const dims = designs?.find((x) => x.name === current)?.size_mm;
    const size = Array.isArray(dims) ? `<span class="chip">${dims.map((v) => (+v).toFixed(1)).join(" × ")} mm</span>` : "";
    if (!measuring) return void ($("#dRead", el).innerHTML = size);
    if (!from || !to) return void ($("#dRead", el).innerHTML = `<span class="chip accent">${from ? "Now press the second point" : "Press two points, or drag from one to the other"}</span>`);
    const [a, b] = [from.p, to.p], d = [b[0] - a[0], -(b[2] - a[2]), b[1] - a[1]];   // in CAD axes
    $("#dRead", el).innerHTML = `<span class="chip accent"><b>${mm(Math.hypot(...d))} mm</b></span><span class="chip">X ${mm(Math.abs(d[0]))}</span><span class="chip">Y ${mm(Math.abs(d[1]))}</span><span class="chip">Z ${mm(Math.abs(d[2]))}</span>`;
  };
  // The line between the two points follows the model as it turns: the viewer moves the dots, the line joins them.
  const rule = () => {
    frame = 0;
    const line = $("#dLine", el), label = $("#dLabel", el), on = measuring && from && to && !mv.hidden;
    line.style.display = on ? "" : "none"; label.hidden = !on;
    if (!on) return;
    const box = stage.getBoundingClientRect(), mid = (name) => { const r = spot(name).getBoundingClientRect(); return [r.left + r.width / 2 - box.left, r.top + r.height / 2 - box.top]; };
    const [a, b] = [mid("from"), mid("to")];
    line.setAttribute("x1", a[0]); line.setAttribute("y1", a[1]); line.setAttribute("x2", b[0]); line.setAttribute("y2", b[1]);
    label.style.left = (a[0] + b[0]) / 2 + "px"; label.style.top = (a[1] + b[1]) / 2 + "px";
    label.textContent = `${mm(Math.sqrt(gap2(from.p, to.p)))} mm`;
    frame = requestAnimationFrame(rule);
  };
  const shown = () => { place("from", measuring ? from : null); place("to", measuring ? to : null); readout(); if (!frame) frame = requestAnimationFrame(rule); };
  const onModel = (e) => measuring && e.target === mv && e.isPrimary !== false;
  // The page's own listeners run before the viewer's (capture), so a press that lands on the model measures and one beside it still turns the view.
  const down = (e) => {
    if (!onModel(e) || e.button > 0) return;
    const at = pick(e.clientX, e.clientY); if (!at) return;
    e.stopPropagation(); e.preventDefault();
    drag = { at, x: e.clientX, y: e.clientY, moved: false, id: e.pointerId, before: [from, to] };
    try { stage.setPointerCapture(e.pointerId); } catch {}
    place("hover", null);
  };
  const move = (e) => {
    if (drag) {
      if (e.pointerId !== drag.id) return;
      e.stopPropagation();
      if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 8) return;
      if (!drag.moved) { drag.moved = true; from = drag.at; to = null; }   // a new measurement: the last one's end point goes
      to = pick(e.clientX, e.clientY) || to; shown();
    } else if (onModel(e) && e.pointerType === "mouse") place("hover", pick(e.clientX, e.clientY));
    else place("hover", null);
  };
  const up = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    e.stopPropagation();
    try { stage.releasePointerCapture(e.pointerId); } catch {}
    const d = drag; drag = null;
    if (e.type === "pointercancel") [from, to] = d.before;
    else if (d.moved) { if (!to) from = null; }                // dragged off the model: nothing measured
    else if (from && !to) to = d.at;                             // the second press
    else { from = d.at; to = null; }                             // the first press, or a new measurement
    shown();
  };
  stage.addEventListener("pointerdown", down, true); stage.addEventListener("pointermove", move, true);
  stage.addEventListener("pointerup", up, true); stage.addEventListener("pointercancel", up, true);
  const loadSnap = async () => {
    const key = `${current}:${tags[current] || ""}`; if (!measuring || !current || snapKey === key) return;
    snapKey = key; snap = null;
    try { const r = await api(`${base}/snap?name=${encodeURIComponent(current)}`); if (alive && snapKey === key) snap = r; } catch { if (snapKey === key) snapKey = ""; }
  };
  $("#dMeasure", el).onclick = () => {
    measuring = !measuring; $("#dMeasure", el).setAttribute("aria-pressed", measuring); stage.classList.toggle("measuring", measuring);
    if (!measuring) { from = to = drag = null; place("hover", null); }
    loadSnap(); shown();
  };

  // ---------- floating panels ----------
  const panels = () => {
    const set = (btn, box, open) => { $(btn, el).setAttribute("aria-expanded", open); $(box, el).hidden = !open || $(btn, el).hidden; };
    set("#dPick", "#dList", panel.list); set("#dChecksBtn", "#dChecks", panel.side === "checks"); set("#dViewsBtn", "#dViews", panel.side === "views");
  };
  // On a narrow screen the two sides would cover each other, so only one panel is open at a time there.
  const narrow = () => stage.clientWidth < 700;
  $("#dPick", el).onclick = () => { panel.list = !panel.list; if (panel.list && narrow()) panel.side = ""; panels(); };
  const side = (name) => () => { panel.side = panel.side === name ? "" : name; if (panel.side && narrow()) panel.list = false; panels(); };
  $("#dChecksBtn", el).onclick = side("checks"); $("#dViewsBtn", el).onclick = side("views");
  const keys = (e) => { if (e.key === "Escape" && (panel.list || panel.side)) { panel = { list: false, side: "" }; panels(); } };
  addEventListener("keydown", keys);

  const filesOf = (name) => state.open.data?.designs.find((d) => d.name === name)?.files || [];
  const paint = () => {
    if (!alive) return;
    const empty = $("#dEmpty", el), show = (sel, on) => { $(sel, el).hidden = !on; };
    const say = (html) => { empty.innerHTML = `<div>${html}</div>`; empty.hidden = false; mv.hidden = true; show("#dBar", false); show("#dChecksBtn", false); show("#dViewsBtn", false); panels(); };
    if (error) { show("#dPick", false); return say(`<p class="error">${esc(error)}</p><p style="margin-top:10px"><button class="btn" id="dRetry">Try again</button></p>`), void ($("#dRetry", el).onclick = load); }
    if (!designs) return;
    const last = current;
    current = designs.find((d) => d.name === wanted)?.name ?? designs[designs.length - 1]?.name ?? null;
    show("#dPick", designs.length > 0);
    $("#dPick", el).innerHTML = `${icon("cube")}<span class="name">${esc(current || "Designs")}</span>${designs.length > 1 ? `<span class="n">${designs.length}</span>` : ""}${icon("chev")}`;
    $("#dPick", el).title = "Choose a design";
    $("#dList", el).innerHTML = designs.map((d) => {
      const render = filesOf(d.name).find((f) => f.path.endsWith("/renders/perspective.png")), st = status(d);
      return `<a class="pick${d.name === current ? " on" : ""}" href="#/w/${id}/design/${encodeURIComponent(d.name)}"${d.name === current ? ' aria-current="true"' : ""}>
        <div class="thumb">${render ? `<img loading="lazy" src="${esc(wsFile(id, render.path, true))}&v=${esc(tags[d.name] || "")}" alt="">` : ""}</div>
        <div class="grow"><b>${esc(d.name)}</b><div class="small muted">${d.completed_at ? "Built " + esc(ago(d.completed_at)) : "Not built yet"}</div></div><span class="pip ${st === "pass" ? "good" : st === "fail" ? "bad" : ""}" title="${st === "pass" ? "Checks pass" : st === "fail" ? "Has problems" : "Not checked"}"></span></a>`;
    }).join("");
    if (!current) return say("<h2>No designs yet</h2><p>Ask Claude to design a part, or to open a file from this workspace as a design. It shows here as it is built.</p>");
    const d = designs.find((x) => x.name === current), st = status(d), probs = Array.isArray(d.problems) ? d.problems : [], files = filesOf(current);
    document.title = `${current} · ${state.open.data?.name || "Design"} · 3D Studio`;
    empty.hidden = true; mv.hidden = false; show("#dBar", true);
    const src = `${base}/object?name=${encodeURIComponent(current)}&v=${tags[current] || ""}`;
    if (mv.getAttribute("src") !== src) {
      mv.setAttribute("src", src);
      if (last !== current || from || to) { from = to = null; }   // a rebuilt model's points may have moved
      loadSnap();
    }
    shown();
    const renders = files.filter((f) => /\/renders\/[^/]+\.png$/.test(f.path) && !/contact/.test(f.path));
    // Only the design's own current files: earlier scripts kept in versions/ and other subfolders are not offered.
    const own = new RegExp(`^design/${current.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^/]+\\.(step|stl|3mf|py)$`, "i"), rank = (f) => ["step", "stl", "3mf", "py"].indexOf(f.path.slice(f.path.lastIndexOf(".") + 1).toLowerCase());
    const exports = files.filter((f) => own.test(f.path)).sort((a, b) => rank(a) - rank(b));
    show("#dChecksBtn", true);
    $("#dChecksBtn", el).className = `btn fbtn ${st === "pass" ? "good" : st === "fail" ? "bad" : ""}`;
    $("#dChecksBtn", el).innerHTML = `${st === "pass" ? icon("check") + "Checks pass" : st === "fail" ? (probs.length ? `${probs.length} problem${probs.length === 1 ? "" : "s"}` : "Not valid") : "Checks"}${icon("chev")}`;
    $("#dChecks", el).innerHTML = `<h3 style="overflow-wrap:anywhere">${esc(current)}</h3>
        <div class="small muted">${d.completed_at ? "Built " + esc(clock(d.completed_at)) : ""}</div>
        ${probs.length ? `<ul class="problems">${probs.slice(0, 8).map((p) => `<li>${esc(problemText(p))}</li>`).join("")}</ul>` : st === "pass" ? `<p class="small" style="margin-top:8px">The shape is valid and no check found a problem.</p>` : ""}
        ${exports.length ? `<div class="label" style="margin-top:14px">Download</div><div class="dl">${exports.map((f) => `<a class="btn sm" href="${esc(wsFile(id, f.path))}">${icon("down")}${esc(/\.py$/i.test(f.path) ? "Script" : f.path.slice(f.path.lastIndexOf(".") + 1).toUpperCase())}</a>`).join("")}</div>` : ""}
        <p class="small muted" style="margin-top:12px">To change it, ask Claude. Each rebuild shows here by itself.</p>`;
    show("#dViewsBtn", renders.length > 0);
    $("#dViews", el).innerHTML = `<div class="renders">${renders.map((f, i) => `<img loading="lazy" data-i="${i}" src="${esc(wsFile(id, f.path, true))}&v=${esc(tags[current] || "")}" alt="${esc(f.path.slice(f.path.lastIndexOf("/") + 1, -4))} view">`).join("")}</div>`;
    $$(".renders img", el).forEach((img) => img.onclick = () => openViewer(renders.map((f) => ({ url: wsFile(id, f.path, true) + "&v=" + (tags[current] || ""), caption: f.path.slice(f.path.lastIndexOf("/") + 1, -4) })), +img.dataset.i));
    panels();
  };

  async function load() {
    try {
      const [r] = await Promise.all([api(`${base}/designs`), loadViewer()]);
      if (!alive) return;
      designs = r.designs || []; tags = r.tags || {}; error = null;
    } catch (e) { if (!alive) return; if (!designs) error = e.message; }
    paint();
  }
  load();
  state.refreshWorkspace();
  // Live: the Model app says when a design is built again. EventSource reconnects by itself.
  events = new EventSource(`${base}/updates`);
  events.onmessage = () => { clearTimeout(timer); timer = setTimeout(() => { load(); state.refreshWorkspace(); }, 300); };
  const stop = state.watch(paint);
  return () => { alive = false; stop(); events.close(); clearTimeout(timer); cancelAnimationFrame(frame); sizes.disconnect(); removeEventListener("resize", fit); removeEventListener("keydown", keys); };
}
