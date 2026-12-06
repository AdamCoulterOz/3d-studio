// The Design step: this workspace's designs in 3D, as last built, updating live
// while Claude rebuilds them. The 3D view is Google's <model-viewer>, loaded from
// its CDN the first time this screen opens.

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

export function showDesign(el, id, wanted) {
  let designs = null, tags = {}, error = null, current = null, showEdges = true, alive = true, timer = null, events = null;
  const base = `model/api/w/${id}`;

  el.innerHTML = `<div class="head"><div class="grow"><h1>Design</h1><p>Parts made or changed for this job. The view updates as each design is built.</p></div><div class="dl" id="dl"></div></div>
    <div class="design"><aside class="card designs" id="dList"></aside>
      <div class="stage3d"><model-viewer id="mv" camera-controls touch-action="pan-y" interaction-prompt="none" shadow-intensity="1" shadow-softness="0.8" exposure="1"
          environment-image="legacy" camera-orbit="35deg 60deg auto" min-camera-orbit="auto auto 1%" alt="The design in 3D"></model-viewer>
        <div class="empty" id="dEmpty" hidden></div>
        <div class="tools" id="dTools" hidden><button class="btn sm" id="dReset" title="Back to the starting view">Reset view</button><button class="btn sm" id="dEdges" aria-pressed="true" title="Show or hide edge lines">Edges</button></div>
        <div class="dims" id="dDims"></div></div>
      <aside class="grid" id="dSide"></aside></div>`;
  // Lighting: the "legacy" environment lights from above and one side, so the top, the sides and the insides of
  // pockets get different shades. The even "neutral" one made a one-colour part look flat.
  const mv = $("#mv", el);

  // The server gives each model two materials: faces and edges. Hiding edges makes their material clear.
  const applyEdges = async () => {
    const m = mv.model?.materials?.find((x) => x.name === "edges"); if (!m) return;
    try { await m.ensureLoaded?.(); } catch { return; }
    m.setAlphaMode(showEdges ? "OPAQUE" : "BLEND");
    m.pbrMetallicRoughness.setBaseColorFactor([0.004, 0.012, 0.016, showEdges ? 1 : 0]);
  };
  mv.addEventListener("load", applyEdges);
  $("#dReset", el).onclick = () => { mv.cameraOrbit = "35deg 60deg auto"; mv.cameraTarget = "auto auto auto"; mv.fieldOfView = "auto"; mv.jumpCameraToGoal?.(); };
  $("#dEdges", el).onclick = () => { showEdges = !showEdges; $("#dEdges", el).setAttribute("aria-pressed", showEdges); applyEdges(); };

  const filesOf = (name) => state.open.data?.designs.find((d) => d.name === name)?.files || [];
  const paint = () => {
    if (!alive) return;
    const empty = $("#dEmpty", el), say = (html) => { empty.innerHTML = `<div>${html}</div>`; empty.hidden = false; mv.hidden = true; $("#dTools", el).hidden = true; $("#dDims", el).innerHTML = ""; $("#dSide", el).innerHTML = ""; $("#dl", el).innerHTML = ""; };
    if (error) { $("#dList", el).hidden = true; return say(`<p class="error">${esc(error)}</p><p style="margin-top:10px"><button class="btn" id="dRetry">Try again</button></p>`), void ($("#dRetry", el).onclick = load); }
    if (!designs) { $("#dList", el).innerHTML = '<div class="sk" style="height:56px"></div>'; return; }
    current = designs.find((d) => d.name === wanted)?.name ?? designs[designs.length - 1]?.name ?? null;
    $("#dList", el).hidden = !designs.length;
    $("#dList", el).innerHTML = `<div class="label" style="padding:8px 10px">Designs</div>` + designs.map((d) => {
      const render = filesOf(d.name).find((f) => f.path.endsWith("/renders/perspective.png")), st = status(d);
      return `<a class="pick${d.name === current ? " on" : ""}" href="#/w/${id}/design/${encodeURIComponent(d.name)}"${d.name === current ? ' aria-current="true"' : ""}>
        <div class="thumb">${render ? `<img loading="lazy" src="${esc(wsFile(id, render.path, true))}&v=${esc(tags[d.name] || "")}" alt="">` : ""}</div>
        <div class="grow"><b>${esc(d.name)}</b><div class="small muted">${d.completed_at ? "Built " + esc(ago(d.completed_at)) : "Not built yet"}</div></div><span class="pip ${st === "pass" ? "good" : st === "fail" ? "bad" : ""}" title="${st === "pass" ? "Checks pass" : st === "fail" ? "Has problems" : "Not checked"}"></span></a>`;
    }).join("");
    if (!current) return say("<h2>No designs yet</h2><p>Ask Claude to design a part, or to open a file from this workspace as a design. It shows here as it is built.</p>");
    const d = designs.find((x) => x.name === current), st = status(d), probs = Array.isArray(d.problems) ? d.problems : [], files = filesOf(current);
    document.title = `${current} · ${state.open.data?.name || "Design"} · 3D Studio`;
    empty.hidden = true; mv.hidden = false; $("#dTools", el).hidden = false;
    const src = `${base}/object?name=${encodeURIComponent(current)}&v=${tags[current] || ""}`;
    if (mv.getAttribute("src") !== src) mv.setAttribute("src", src);
    $("#dDims", el).innerHTML = Array.isArray(d.size_mm) ? `<span class="chip">${d.size_mm.map((v) => (+v).toFixed(1)).join(" × ")} mm</span>` : "";
    const chip = st === "pass" ? `<span class="chip good">${icon("check")}Checks pass</span>` : st === "fail" ? `<span class="chip bad">${probs.length ? `${probs.length} problem${probs.length === 1 ? "" : "s"}` : "Not valid"}</span>` : "";
    const renders = files.filter((f) => /\/renders\/[^/]+\.png$/.test(f.path) && !/contact/.test(f.path));
    $("#dSide", el).innerHTML = `<section class="card pad"><div class="row" style="margin-bottom:6px"><h3 class="grow" style="overflow-wrap:anywhere">${esc(current)}</h3>${chip}</div>
        <div class="small muted">${d.completed_at ? "Built " + esc(clock(d.completed_at)) : ""}</div>
        ${probs.length ? `<ul class="problems">${probs.slice(0, 8).map((p) => `<li>${esc(problemText(p))}</li>`).join("")}</ul>` : ""}
        <p class="small muted" style="margin-top:10px">To change it, ask Claude. Each rebuild shows here by itself.</p></section>
      ${renders.length ? `<section class="card pad"><h3 style="margin-bottom:8px">Views</h3><div class="renders">${renders.map((f, i) => `<img loading="lazy" data-i="${i}" src="${esc(wsFile(id, f.path, true))}&v=${esc(tags[current] || "")}" alt="${esc(f.path.slice(f.path.lastIndexOf("/") + 1, -4))} view">`).join("")}</div></section>` : ""}`;
    $$(".renders img", el).forEach((img) => img.onclick = () => openViewer(renders.map((f) => ({ url: wsFile(id, f.path, true) + "&v=" + (tags[current] || ""), caption: f.path.slice(f.path.lastIndexOf("/") + 1, -4) })), +img.dataset.i));
    // Only the design's own current files: earlier scripts kept in versions/ and other subfolders are not offered.
    const own = new RegExp(`^design/${current.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^/]+\\.(step|stl|3mf|py)$`, "i"), rank = (f) => ["step", "stl", "3mf", "py"].indexOf(f.path.slice(f.path.lastIndexOf(".") + 1).toLowerCase());
    const exports = files.filter((f) => own.test(f.path)).sort((a, b) => rank(a) - rank(b));
    $("#dl", el).innerHTML = exports.map((f) => `<a class="btn sm" href="${esc(wsFile(id, f.path))}">${icon("down")}${esc(/\.py$/i.test(f.path) ? "Script" : f.path.slice(f.path.lastIndexOf(".") + 1).toUpperCase())}</a>`).join("");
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
  return () => { alive = false; stop(); events.close(); clearTimeout(timer); };
}
