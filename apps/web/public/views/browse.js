// Find and Browse: one search across Printables, MakerWorld and Thingiverse, each
// model's page with its AI summary, the Saved list and the sign-ins. Inside a
// workspace this is the Find step and files go into that workspace; outside one
// it is Browse. The screen keeps its results while you look at other screens.

import { $, $$, esc, icon, num, day, size, api, toast, store } from "../lib.js";
import * as state from "../state.js";
import { openViewer, viewerOpen } from "./photos.js";

let B = "#/browse";   // where this screen's links start: "#/browse" or "#/w/<id>/find"
let WS = null;        // the open workspace, when this is its Find step
const route = { view: "", q: "", from: "", keepFrom: false };

export function mount(el) {
  el.innerHTML = `
  <section id="v-search">
    <form class="finder" id="searchForm" role="search"><div class="search">${icon("search")}<input class="field" id="q" type="search" placeholder="Search for something to print" autocomplete="off" aria-label="Search models"></div><button class="btn primary">Search</button></form>
    <div id="home">
      <div class="hero"><h1 id="heroTitle">Find something to print</h1><p>One search across Printables, MakerWorld and Thingiverse.</p><div class="recent" id="recent"></div></div>
      <div id="homeSaved"></div>
    </div>
    <div id="found" class="hidden">
      <div class="filters">
        <span id="resultCount"></span><span class="sp"></span>
        <span class="muted">From</span>
        <button type="button" class="toggle on" data-site="printables">Printables</button>
        <button type="button" class="toggle on" data-site="makerworld">MakerWorld</button>
        <button type="button" class="toggle on" data-site="thingiverse">Thingiverse</button>
        <button type="button" class="toggle" id="free">Free only</button>
        <button type="button" class="toggle hidden" id="pickMode" title="Pick results that are the same model, to show them as one">Merge duplicates</button>
        <select id="sort" aria-label="Sort"><option value="relevance">Best match</option><option value="popular">Popular</option><option value="newest">Newest</option></select>
      </div>
      <div class="site-note hidden" id="siteNote"></div>
      <div class="grid" id="results"></div>
      <div class="more" id="more"></div>
    </div>
  </section>
  <div class="mergebar hidden" id="mergeBar"><span id="mergeCount"></span><button class="btn sm primary" id="mergeBtn">Show as one model</button><button class="btn sm ghost" id="mergeCancel">Cancel</button></div>
  <section id="v-model" class="hidden"></section>
  <section id="v-saved" class="hidden"></section>
  <section id="v-settings" class="hidden settings"></section>`;
  wire();
  paintFilters();
  api("browse/api/saved").then((r) => setSaved(r.items), () => { savedOn = false; });
}

const SITE = { printables: "Printables", makerworld: "MakerWorld", thingiverse: "Thingiverse" };
const keyOf = (m) => m.site + ":" + m.id;
const hrefOf = (m) => `${B}/m/${m.site}/${encodeURIComponent(m.id)}`;
const paras = (t) => String(t ?? "").split(/\n{2,}/).filter((p) => p.trim()).map((p) => `<p>${esc(p.trim()).replace(/\n/g, "<br>")}</p>`).join("");
// A smaller copy of a picture that won't load falls back to the full picture, once.
document.addEventListener("error", (e) => {
  const img = e.target;
  if (img.tagName === "IMG" && img.dataset.full && img.src !== img.dataset.full) { const full = img.dataset.full; delete img.dataset.full; img.src = full; }
}, true);
// ---------- saved list ----------
const known = new Map();   // every model card seen this visit, by "site:id"
let saved = new Map();     // the Saved list, by "site:id"
let savedOn = true;
function setSaved(items) {
  saved = new Map(items.map((m) => [keyOf(m), m]));
  $$("[data-save]").forEach(paintHeart);
  if (route.view === "saved") showSaved();
  if (route.view === "search" && !route.q) showHome();
}
function paintHeart(b) {
  const on = saved.has(b.dataset.save);
  b.classList.toggle(b.classList.contains("heart") ? "on" : "saved", on);
  b.setAttribute("aria-pressed", on); b.title = on ? "Remove from Saved" : "Save";
  const l = $(".lbl", b); if (l) l.textContent = on ? "Saved" : "Save";
}
async function toggleSave(key) {
  const [site, ...rest] = key.split(":"), id = rest.join(":"), was = saved.has(key);
  // Show the change straight away; put it back if the server says no.
  const before = [...saved.values()];
  setSaved(was ? before.filter((m) => keyOf(m) !== key) : [{ ...(known.get(key) || { site, id, title: "", stats: {} }), savedAt: new Date().toISOString() }, ...before]);
  try { setSaved((await api(was ? "browse/api/saved/remove" : "browse/api/saved", { body: { site, id } })).items); }
  catch (err) { setSaved(before); toast("Couldn't update Saved: " + err.message); }
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-save]");
  if (b) { e.preventDefault(); e.stopPropagation(); toggleSave(b.dataset.save); }
});

// ---------- cards ----------
function card(m) {
  known.set(keyOf(m), m);
  const s = m.stats || {};
  return `<a class="card" href="${hrefOf(m)}" data-key="${esc(keyOf(m))}"><span class="tick">${icon("check")}</span>
    <div class="pic">${m.thumbnail ? `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(m.thumbnail)}" alt="">` : ""}</div>
    ${inWorkspace().has(keyOf(m)) ? `<span class="chip good inws">${icon("check")}In this workspace</span>` : m.paid ? '<span class="chip paid">Paid</span>' : ""}
    ${savedOn ? `<button class="heart${saved.has(keyOf(m)) ? " on" : ""}" data-save="${esc(keyOf(m))}" aria-label="Save">${icon("heart")}</button>` : ""}
    <div class="body"><div class="title">${esc(m.title)}</div><div class="by">${esc(m.author?.name || "")}</div>
      <div class="foot">${s.likes != null ? `<span>${icon("heart")} ${num(s.likes)}</span>` : ""}${s.downloads != null ? `<span>${icon("down")} ${num(s.downloads)}</span>` : ""}
      <span class="src">${esc(SITE[m.site])}</span></div></div></a>`;
}

// ---------- search ----------
const search = { key: "", q: "", next: null, loading: false, total: 0 };

// The same model is often posted on more than one site. The server works out
// which results are copies of each other; each set shows as one card.
let shown = [], groupOf = new Map(), matchCtl = null, matchOn = true;
const picked = new Set();
function applyGroups() {
  const els = new Map($$("#results .card[data-key]").map((el) => [el.dataset.key, el])), first = new Set();
  for (const m of shown) {
    const k = keyOf(m), el = els.get(k), g = groupOf.get(k), src = el && $(".src", el);
    if (!el) continue;
    if (g && first.has(g.id)) { el.classList.add("hidden-copy"); continue; }
    el.classList.remove("hidden-copy");
    const sites = g ? [...new Set([m.site, ...g.members.map((x) => x.site)])] : [m.site];
    const text = sites.map((x) => SITE[x]).join(" · ");
    if (g) first.add(g.id);
    if (src.textContent !== text) {
      src.textContent = text; src.title = g ? "Same model on each site: " + g.why.join(", ") : "";
      if (g) { el.classList.remove("joined"); void el.offsetWidth; el.classList.add("joined"); }
    }
  }
}
function setGroups(groups, replace) {
  if (replace) groupOf = new Map();
  for (const g of groups) for (const m of g.members) groupOf.set(m.key, g);
  applyGroups();
}
// The server answers straight away with what it already knows, then again as it compares pictures and pages.
async function matchShown() {
  if (!matchOn || !shown.length) return;
  matchCtl?.abort(); const ctl = matchCtl = new AbortController();
  try {
    const res = await fetch("browse/api/match", { method: "POST", signal: ctl.signal, credentials: "same-origin",
      headers: { "x-requested-with": "model-search", "content-type": "application/json" }, body: JSON.stringify({ keys: shown.slice(-200).map(keyOf) }) });
    if (res.status === 404) { matchOn = false; return; }
    if (!res.ok || !res.body) return;
    $("#pickMode").classList.remove("hidden");
    const reader = res.body.getReader(), dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line) continue;
        const msg = JSON.parse(line); if (msg.groups && ctl === matchCtl) setGroups(msg.groups, true);
      }
    }
  } catch (err) { if (err.name !== "AbortError") console.warn("matching stopped", err); }
}
// Merging by hand: turn on picking, tap the cards that are the same model, then join them.
function setPicking(on) {
  $("#results").classList.toggle("picking", on); $("#pickMode").classList.toggle("on", on);
  if (!on) { picked.clear(); $$("#results .card.picked").forEach((c) => c.classList.remove("picked")); }
  paintMergeBar();
}
function paintMergeBar() {
  const on = $("#results").classList.contains("picking") && route.view === "search";
  $("#mergeBar").classList.toggle("hidden", !on);
  $("#mergeCount").textContent = picked.size < 2 ? "Tap the results that are the same model" : picked.size + " picked";
  $("#mergeBtn").disabled = picked.size < 2;
}
const filters = store.get("filters", { sites: ["printables", "makerworld", "thingiverse"], sort: "relevance", free: false });
function paintFilters() {
  $$(".toggle[data-site]").forEach((b) => b.classList.toggle("on", filters.sites.includes(b.dataset.site)));
  $("#free").classList.toggle("on", filters.free); $("#sort").value = filters.sort;
}
function filtersChanged() { store.set("filters", filters); paintFilters(); if (search.q) runSearch(search.q, true); }
function wire() {
$("#pickMode").onclick = () => setPicking(!$("#results").classList.contains("picking"));
$("#mergeCancel").onclick = () => setPicking(false);
$("#mergeBtn").onclick = async () => {
  $("#mergeBtn").disabled = true;
  try { const r = await api("browse/api/match/merge", { body: { keys: [...picked] } }); details.clear(); setGroups([r.group]); setPicking(false); toast("Done. Those now show as one model."); }
  catch (err) { toast(err.message); paintMergeBar(); }
};
$("#results").addEventListener("click", (e) => {
  const c = e.target.closest(".card[data-key]");
  if (!c || !$("#results").classList.contains("picking")) return;
  e.preventDefault();
  if (picked.has(c.dataset.key)) picked.delete(c.dataset.key); else if (picked.size < 8) picked.add(c.dataset.key);
  c.classList.toggle("picked", picked.has(c.dataset.key)); paintMergeBar();
});
$$(".toggle[data-site]").forEach((b) => b.onclick = () => {
  const on = filters.sites.includes(b.dataset.site);
  if (on && filters.sites.length === 1) return;
  filters.sites = on ? filters.sites.filter((s) => s !== b.dataset.site) : [...filters.sites, b.dataset.site]; filtersChanged();
});
$("#free").onclick = () => { filters.free = !filters.free; filtersChanged(); };
$("#sort").onchange = () => { filters.sort = $("#sort").value; filtersChanged(); };
$("#searchForm").onsubmit = (e) => { e.preventDefault(); const q = $("#q").value.trim(); if (q) location.hash = `${B}/s/${encodeURIComponent(q)}`; };
}

function showHome() {
  $("#home").classList.remove("hidden"); $("#found").classList.add("hidden");
  const recent = store.get("recent", []);
  $("#recent").innerHTML = recent.map((q) => `<a class="btn sm" href="${B}/s/${encodeURIComponent(q)}">${esc(q)}</a>`).join("");
  const list = [...saved.values()].slice(0, 8);
  $("#homeSaved").innerHTML = list.length ? `<div class="sec-title">Saved</div><div class="grid">${list.map(card).join("")}</div>${saved.size > 8 ? `<div class="more"><a class="btn" href="#/saved">All ${saved.size} saved</a></div>` : ""}` : "";
}

async function runSearch(q, force) {
  const key = JSON.stringify([q, filters]);
  $("#home").classList.add("hidden"); $("#found").classList.remove("hidden");
  if (key === search.key && !force) return;
  Object.assign(search, { key, q, next: null, total: 0 });
  shown = []; groupOf = new Map(); matchCtl?.abort(); setPicking(false);
  store.set("recent", [q, ...store.get("recent", []).filter((x) => x !== q)].slice(0, 8));
  $("#results").innerHTML = Array.from({ length: 8 }, () => '<div class="card"><div class="pic sk"></div><div class="body"><div class="sk" style="height:16px;width:80%"></div><div class="sk" style="height:12px;width:45%;margin-top:6px"></div></div></div>').join("");
  $("#resultCount").textContent = "Searching…"; $("#siteNote").classList.add("hidden"); $("#more").innerHTML = "";
  await loadPage(key, false);
}
async function loadPage(key, more) {
  if (search.loading && more) return;
  search.loading = true;
  const params = new URLSearchParams({ q: search.q, sites: filters.sites.join(","), sort: filters.sort, free: filters.free ? "1" : "0", limit: "16" });
  if (more && search.next) params.set("cursor", search.next);
  try {
    const r = await api("browse/api/search?" + params);
    if (key !== search.key) return;
    search.next = r.next || null;
    if (!more) {
      $("#results").innerHTML = "";
      const totals = r.sites.filter((s) => s.ok && s.total != null);
      $("#resultCount").textContent = totals.length ? `About ${num(totals.reduce((n, s) => n + s.total, 0))} models` : "";
      const bad = r.sites.filter((s) => !s.ok);
      $("#siteNote").innerHTML = bad.map((s) => `${esc(SITE[s.site])} didn't answer: ${esc(s.error)}`).join("<br>");
      $("#siteNote").classList.toggle("hidden", !bad.length);
    }
    const have = new Set(shown.map(keyOf)), fresh = r.results.filter((m) => !have.has(keyOf(m)) && have.add(keyOf(m)));
    shown.push(...fresh);
    $("#results").insertAdjacentHTML("beforeend", fresh.map(card).join(""));
    applyGroups(); matchShown();
    if (!more && !r.results.length) $("#results").innerHTML = '<div class="empty" style="grid-column:1/-1">Nothing found. Try fewer or different words.</div>';
    $("#more").innerHTML = search.next ? '<button class="btn" id="moreBtn">More results</button>' : "";
    if (search.next) { $("#moreBtn").onclick = () => loadPage(key, true); watchMore(); }
  } catch (err) {
    if (key !== search.key) return;
    if (!more) $("#results").innerHTML = "";
    $("#more").innerHTML = `<p class="error">${esc(err.message)}</p><button class="btn" id="moreBtn">Try again</button>`;
    $("#moreBtn").onclick = () => loadPage(key, more);
  } finally { search.loading = false; }
}
// Load the next page by itself when the button scrolls into view.
const moreWatcher = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting) && route.view === "search") $("#moreBtn")?.click(); }, { rootMargin: "600px" });
function watchMore() { moreWatcher.disconnect(); const b = $("#moreBtn"); if (b) moreWatcher.observe(b); }

// ---------- saved view ----------
function showSaved() {
  const list = [...saved.values()];
  $("#v-saved").innerHTML = `<div class="filters"><h1 style="font-size:24px;color:var(--text)">Saved</h1><span class="sp"></span><span>${list.length} model${list.length === 1 ? "" : "s"}</span></div>` +
    (list.length ? `<div class="grid">${list.map(card).join("")}</div>` : `<div class="empty">${savedOn ? "Nothing saved yet. Tap the heart on any model to keep it here." : "The Saved list isn't set up on this server."}</div>`);
}
// ---------- model view ----------
const gallery = { pics: [], at: 0 };
const details = new Map();
function galleryGo(i) {
  const n = gallery.pics.length; if (!n) return;
  gallery.at = (i + n) % n;
  const p = gallery.pics[gallery.at], img = $("#stageImg"); if (!img) return;
  img.dataset.full = p.url; img.src = p.preview || p.url; img.alt = p.caption || "";
  $("#stagePos").textContent = `${gallery.at + 1} / ${n}`;
  $$("#thumbs button").forEach((b, k) => b.classList.toggle("on", k === gallery.at));
  const nextUp = gallery.pics[(gallery.at + 1) % n]; new Image().src = nextUp.preview || nextUp.url;
}
/** Draw the photo gallery with these photos (the listing's, or the chosen variant's). */
function setGallery(pics) {
  const el = $("#gal"); if (!el) return;
  gallery.pics = pics || []; gallery.at = 0;
  el.innerHTML = gallery.pics.length ? `<div class="stage"><img id="stageImg" referrerpolicy="no-referrer" alt="">
      ${gallery.pics.length > 1 ? `<button class="arrow prev" id="gPrev" aria-label="Previous photo">${icon("left")}</button><button class="arrow next" id="gNext" aria-label="Next photo">${icon("right")}</button>` : ""}
      <button class="big" id="gBig">${icon("grow")} View big</button><span class="pos" id="stagePos"></span></div>
    ${gallery.pics.length > 1 ? `<div class="thumbs" id="thumbs">${gallery.pics.map((p, i) => `<button data-i="${i}" aria-label="Photo ${i + 1}"><img loading="lazy" referrerpolicy="no-referrer" src="${esc(p.preview || p.url)}" data-full="${esc(p.url)}" alt=""></button>`).join("")}</div>` : ""}` : '<div class="stage"></div>';
  if (!gallery.pics.length) return;
  galleryGo(0);
  const big = () => openViewer(gallery.pics, gallery.at, (i) => galleryGo(i));
  $("#stageImg").onclick = big; $("#gBig").onclick = big;
  $("#gPrev")?.addEventListener("click", () => galleryGo(gallery.at - 1));
  $("#gNext")?.addEventListener("click", () => galleryGo(gallery.at + 1));
  $$("#thumbs button").forEach((b) => b.onclick = () => galleryGo(+b.dataset.i));
}
function videoEmbed(url) {
  const yt = /(?:youtube(?:-nocookie)?\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([\w-]{6,})/.exec(url);
  if (yt) return `<iframe src="https://www.youtube-nocookie.com/embed/${esc(yt[1])}" allowfullscreen loading="lazy"></iframe>`;
  const vm = /vimeo\.com\/(?:video\/)?(\d+)/.exec(url);
  if (vm) return `<iframe src="https://player.vimeo.com/video/${esc(vm[1])}" allowfullscreen loading="lazy"></iframe>`;
  if (/\.(mp4|webm|mov)(\?|$)/i.test(url)) return `<video controls preload="metadata" src="${esc(url)}"></video>`;
  return `<a class="link" href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>`;
}

let modelToken = 0;
async function showModel(site, id) {
  const token = ++modelToken, key = site + ":" + id, q = `site=${site}&id=${encodeURIComponent(id)}`;
  const view = $("#v-model"), seen = known.get(key) || saved.get(key);
  const backTo = route.from || (search.q ? `${B}/s/${encodeURIComponent(search.q)}` : B);
  view.innerHTML = `<a class="back" href="${esc(backTo)}">${icon("left")} ${backTo === "#/saved" ? "Saved" : search.q && backTo !== B ? "Results" : "Search"}</a>
    <div class="model"><div class="gal"><div class="stage sk"></div></div>
    <div><div class="m-head"><h1>${esc(seen?.title || "")}</h1></div><div class="block"><div class="sk" style="height:120px"></div></div></div></div>`;
  let m;
  try { m = details.get(key) || await api("browse/api/model?" + q); } catch (err) {
    if (token === modelToken) view.querySelector(".model").innerHTML = `<div class="empty" style="grid-column:1/-1"><p class="error">${esc(err.message)}</p></div>`;
    return;
  }
  if (token !== modelToken) return;
  details.set(key, m); known.set(key, m);
  const s = m.stats || {}, g = m.group;
  if (g) setGroups([g]);
  // With several copies, the summary and the comments cover all of them (this copy first).
  const gq = g ? "keys=" + encodeURIComponent([key, ...g.members.map((x) => x.key).filter((k) => k !== key)].join(",")) : q;
  view.querySelector(".model").innerHTML = `
    <div class="gal" id="gal"></div>
    <div>
      <div class="m-head"><h1 id="mTitle">${esc(m.title)}</h1><p class="tagline hidden" id="mTagline"></p>
        <div class="byline">${m.author?.name ? `<span>by ${m.author.url ? `<a href="${esc(m.author.url)}" target="_blank" rel="noopener">${esc(m.author.name)}</a>` : esc(m.author.name)}</span>` : ""}
          ${m.published ? `<span>${esc(day(m.published))}</span>` : ""}
          ${s.likes != null ? `<span>${icon("heart")} ${num(s.likes)}</span>` : ""}${s.downloads != null ? `<span>${icon("down")} ${num(s.downloads)}</span>` : ""}
          ${s.makes != null ? `<span>${num(s.makes)} makes</span>` : ""}${m.paid ? '<span class="chip">Paid</span>' : ""}
          <span>on <a href="${esc(m.url)}" target="_blank" rel="noopener">${esc(SITE[m.site])}</a></span></div>
        ${g ? `<div class="copies"><span>Same model on</span>${g.members.map((x) => `<a class="btn sm${x.key === key ? " on" : ""}" href="${hrefOf(x)}" data-copy title="${esc(x.title)}${x.author ? " by " + esc(x.author) : ""}">${esc(SITE[x.site])}</a>`).join("")}
          <a class="link" href="#" id="notSame" title="Why they were matched: ${esc(g.why.join(", "))}">Not the same?</a></div>` : ""}
        <div class="actions">${savedOn ? `<button class="btn" data-save="${esc(key)}">${icon("heart")} <span class="lbl">Save</span></button>` : ""}
          <a class="btn" href="#files" id="toFiles">${icon("down")} Files</a>
          <a class="btn ghost" href="${esc(m.url)}" target="_blank" rel="noopener">Open original ${icon("out")}</a></div></div>
      <div id="sum"><div class="block"><div class="working"><span class="dot"></span><span>Reading ${g ? "every copy of the listing" : "the listing"}, the files, the photos and ${s.comments && !g ? "about " + num(s.comments) + " comments" : "the comments"}… a first summary can take a minute.</span></div>
        <div class="sk" style="height:110px"></div><div class="tiles" style="margin-top:14px">${'<div class="sk" style="height:58px"></div>'.repeat(8)}</div></div></div>
      <div class="block" id="files"><h2>Files</h2><div id="wsBar"></div><div id="fileList"><div class="sk" style="height:60px"></div></div></div>
      ${m.videos?.length ? `<div class="block videos"><h2>Videos</h2>${m.videos.map((v) => `<p style="margin-bottom:10px">${videoEmbed(v.url)}</p>`).join("")}</div>` : ""}
      <div class="block" id="about"><h2>From the designer</h2>
        ${m.remixOf?.length ? `<p class="muted small" style="margin-bottom:8px">Remix of ${m.remixOf.map((r) => `<a class="link" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.title || r.url)}</a>`).join(", ")}</p>` : ""}
        <div class="prose" id="origDesc">${paras(m.description) || '<p class="muted">No description.</p>'}</div></div>
      <div class="block" id="comments"><h2>Comments${s.comments ? ` <span class="chip">${num(s.comments)}</span>` : ""}</h2><div id="commentList"><button class="btn" id="loadComments">Show comments</button></div></div>
    </div>`;
  $$("[data-save]", view).forEach(paintHeart);
  setGallery(m.images || []);
  $("#toFiles").onclick = (e) => { e.preventDefault(); $("#files").scrollIntoView({ behavior: "smooth" }); };
  $("#loadComments").onclick = () => loadComments(gq);
  // Moving between copies keeps the way back to the results.
  $$("[data-copy]", view).forEach((a) => a.onclick = () => { route.keepFrom = true; });
  $("#notSame")?.addEventListener("click", async (e) => {
    e.preventDefault();
    try { await api("browse/api/match/split", { body: { key } }); details.clear(); groupOf.delete(key); toast("Got it. This one is kept apart from now on."); matchShown(); showModel(site, id); }
    catch (err) { toast(err.message); }
  });
  const state_ = { token, q, sumQ: gq, m, site, id, files: null, summary: null };
  paintWsBar(state_);
  api("browse/api/files?" + q).then((f) => { state_.files = f; }, (err) => { state_.files = []; state_.filesError = err.message; }).then(() => token === modelToken && paintFiles(state_));
  loadSummary(state_);
}

// ---------- summary ----------
const WORDS = {
  rating: { recommended: ["Recommended", "good"], good_with_caveats: ["Good, with caveats", "good"], mixed: ["Mixed", "warn"], risky: ["Risky", "bad"], not_enough_info: ["Not enough to say", ""] },
  overall: { positive: ["Makers like it", "good"], mostly_positive: ["Makers mostly like it", "good"], mixed: ["Makers are split", "warn"], mostly_negative: ["Makers mostly unhappy", "bad"], negative: ["Makers unhappy", "bad"], not_enough_feedback: ["Little feedback yet", ""] },
  difficulty: { easy: ["Easy", "good"], moderate: ["Moderate", "warn"], hard: ["Hard", "bad"] },
  supports: { none: ["None needed", "good"], optional: ["Optional", ""], required: ["Required", "warn"] },
  colors: { single_color: ["Single colour", ""], multicolor_optional: ["Multicolour optional", ""], multicolor_required: ["Multicolour needed", "warn"] },
  assembly: { none: ["None", "good"], snap_fit: ["Snap fit", ""], glue: ["Glue", ""], screws: ["Screws", ""], mixed: ["Several steps", ""] },
  customizable: { no: ["No", ""], parametric: ["Parametric", "good"], source_files: ["Source files included", "good"] },
  yes: { yes: ["Yes", "good"], no: ["No", ""], allowed: ["Allowed", "good"], not_allowed: ["Not allowed", "warn"], required: ["Required", ""], not_required: ["Not required", ""] },
  kind: { functional_part: "Functional part", organiser: "Organiser", tool: "Tool", household: "Household", toy_or_game: "Toy or game", decor_or_art: "Decor or art", gadget_or_electronics: "Gadget or electronics", printer_upgrade: "Printer upgrade", wearable_or_cosplay: "Wearable or cosplay", miniature: "Miniature", educational: "Educational", test_or_calibration: "Test or calibration" },
};
const word = (set, v) => WORDS[set][v] || null;
const list = (xs, cls, f = esc) => `<ul class="clean ${cls || ""}">${xs.map((x) => `<li>${f(x)}</li>`).join("")}</ul>`;
const count = (n) => n > 1 ? `<span class="n">${n} mentions</span>` : "";

function summaryHtml(r) {
  const s = r.summary, p = s.print || {}, b = s.build || {}, d = s.design || {}, c = s.community || {}, v = s.verdict || {}, lic = d.license || {};
  const [vWord, vTone] = word("rating", v.rating) || ["", ""], [cWord, cTone] = word("overall", c.overall) || ["", ""];
  const tiles = [];
  const tile = (k, val, tone) => { if (val != null && val !== "" && val !== false) tiles.push(`<div class="tile"><div class="k">${k}</div><div class="v ${tone || ""}">${esc(val)}</div></div>`); };
  const pick = (k, set, val) => { const w = word(set, val); if (w) tile(k, w[0], w[1]); };
  pick("Difficulty", "difficulty", p.difficulty);
  pick("Supports", "supports", p.supports);
  tile("Material", p.recommended_material || (p.materials || []).slice(0, 3).join(", "));
  tile("Layer height", p.layer_height); tile("Infill", p.infill); tile("Walls", p.walls); tile("Nozzle", p.nozzle);
  tile("Print time", p.print_time); tile("Filament", p.filament_used);
  if (p.colors && p.colors !== "unknown") tile("Colours", word("colors", p.colors)[0] + (p.color_count > 1 ? ` (${p.color_count})` : ""), word("colors", p.colors)[1]);
  if (p.printed_parts) tile("Printed parts", p.printed_parts + (p.plates ? ` on ${p.plates} plate${p.plates === 1 ? "" : "s"}` : ""));
  if (p.print_in_place === "yes") tile("Print in place", "Yes", "good");
  tile("Smallest bed", p.min_bed_size); tile("Size", b.dimensions);
  pick("Assembly", "assembly", b.assembly);
  if (b.hardware) tile("Extra parts", b.hardware.length ? `${b.hardware.length} to buy` : "None", b.hardware.length ? "warn" : "good");
  pick("Customisable", "customizable", d.customizable);
  pick("Selling prints", "yes", lic.commercial_use);
  const rows = (pairs) => { const r2 = pairs.filter(([, val]) => val != null && val !== "" && !(Array.isArray(val) && !val.length)); return r2.length ? `<dl class="rows">${r2.map(([k, val]) => `<dt>${k}</dt><dd>${Array.isArray(val) ? val.map(esc).join("<br>") : esc(val)}</dd>`).join("")}</dl>` : ""; };
  const printNotes = rows([["Materials", (p.materials || []).join(", ")], ["Difficulty", p.difficulty_reason], ["Supports", p.supports_note], ["Orientation", p.orientation], ["Bed adhesion", p.bed_adhesion], ["Printer", p.printer_notes], ["Other settings", p.other_settings]]);
  const buildBits = [
    b.hardware?.length ? `<h3>Parts to buy</h3>${list(b.hardware, "", (x) => `${x.quantity ? `<b>${esc(x.quantity)}</b> ` : ""}${esc(x.item)}${x.required ? "" : ' <span class="n">optional</span>'}${x.note ? `<div class="fix">${esc(x.note)}</div>` : ""}`)}` : "",
    b.tools?.length ? `<h3>Tools</h3>${list(b.tools)}` : "",
    b.assembly_steps?.length ? `<h3>Putting it together</h3><ol class="howto">${b.assembly_steps.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>` : "",
    b.post_processing?.length ? `<h3>Finishing</h3>${list(b.post_processing)}` : "",
  ].join("");
  const about = rows([["Type", WORDS.kind[s.kind]], ["Good for", (s.use_cases || []).join(", ")], ["Fits", (s.compatible_with || []).join(", ")], ["Licence", [lic.name, lic.plain].filter(Boolean).join(". ")],
    ["Remixing", word("yes", lic.remixing)?.[0]], ["Credit", word("yes", lic.attribution)?.[0]], ["Editable files", (d.source_formats || []).join(", ")], ["Remix", d.is_remix ? d.remix_note || "This is a remix of another model." : ""]]);
  return `
    <div class="verdict ${vTone}"><div class="chips">${vWord ? `<span class="chip ${vTone}">${vWord}</span>` : ""}${cWord ? `<span class="chip ${cTone}">${cWord}</span>` : ""}<span class="ai">${icon("spark")} AI summary</span></div>
      <div class="line">${esc(v.headline || s.tagline || "")}</div>${v.reasons?.length ? list(v.reasons) : ""}</div>
    ${s.watch_outs?.length ? `<div class="block callout"><h3>Know before you print</h3>${list(s.watch_outs)}</div>` : ""}
    <div class="block prose"><p>${esc(s.overview || "")}</p>${s.highlights?.length ? `<div style="margin-top:12px">${list(s.highlights, "tip")}</div>` : ""}</div>
    ${tiles.length ? `<div class="block"><h2>At a glance</h2><div class="tiles">${tiles.join("")}</div></div>` : ""}
    <div class="block"><h2>What makers say</h2><p>${esc(c.summary || "")}</p>
      ${c.positives?.length || c.issues?.length ? `<div class="cols" style="margin-top:14px">
        <div class="panel"><h3>Good</h3>${c.positives?.length ? list(c.positives, "good", (x) => esc(x.point) + count(x.mentions)) : '<p class="muted">Nothing specific.</p>'}</div>
        <div class="panel"><h3>Problems</h3>${c.issues?.length ? list(c.issues, "bad", (x) => `<span class="sev ${esc(x.severity)}">${esc(x.severity)}</span>${esc(x.issue)}${count(x.mentions)}${x.fix ? `<div class="fix"><b>Fix:</b> ${esc(x.fix)}</div>` : ""}`) : '<p class="muted">None reported.</p>'}</div></div>` : ""}
      ${c.tips?.length ? `<h3>Tips from makers</h3>${list(c.tips, "tip")}` : ""}
      ${c.questions?.length ? `<h3>Questions asked</h3><div class="qa">${c.questions.map((x) => `<div><div class="q">${esc(x.question)}</div><div class="a">${x.answer ? esc(x.answer) : "No answer yet."}</div></div>`).join("")}</div>` : ""}</div>
    ${printNotes ? `<div class="block"><h2>Printing</h2>${printNotes}</div>` : ""}
    ${buildBits ? `<div class="block"><h2>Building it</h2>${buildBits}</div>` : ""}
    ${s.description?.length ? `<div class="block prose"><h2>About this model</h2>${s.description.map((x) => `${x.heading ? `<h3>${esc(x.heading)}</h3>` : ""}${paras(x.body)}`).join("")}</div>` : ""}
    ${about || d.tags?.length ? `<div class="block"><h2>Details</h2>${about}${d.tags?.length ? `<div style="margin-top:14px">${d.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div>` : ""}</div>` : ""}
    <p class="foot-note">${icon("spark")} ${r.cached ? "Summary" : "New summary"} written ${esc(day(r.createdAt))} by ${esc(r.model)} from the listing, its files and ${s.comments_read ?? 0} comments${r.copies?.length > 1 ? ` across ${r.copies.length} copies` : ""}.
      <a class="link" href="#" id="sumRefresh">Write a new one</a> · <a class="link" href="#" id="sumJson">Show the data</a></p><pre id="sumRaw" class="raw hidden"></pre>`;
}

async function loadSummary(state, refresh) {
  const el = $("#sum"), alive = () => state.token === modelToken && $("#sum") === el;
  if (refresh) el.innerHTML = '<div class="block"><div class="working"><span class="dot"></span><span>Writing a new summary… this can take a minute.</span></div><div class="sk" style="height:110px"></div></div>';
  try {
    const r = await api("browse/api/summary?" + state.sumQ + (refresh ? "&refresh=1" : ""), { body: {} });
    if (!alive()) return;
    if (!r.summary?.verdict) throw new Error("The summary came back in an older shape. Write a new one.");
    state.summary = r.summary;
    state.variants = r.variants || [];
    // Start on the variant this listing belongs to, else the recommended one.
    const here = state.variants.findIndex((v) => v.listings.some((l) => l.site === state.site && String(l.id) === String(state.id)));
    state.variant = here >= 0 ? here : Math.max(0, state.variants.findIndex((v) => v.recommended));
    el.innerHTML = summaryHtml(r);
    if (state.variants.length) setGallery(state.variants[state.variant].photos);
    if (r.summary.title) $("#mTitle").textContent = r.summary.title;
    if (r.summary.title && r.summary.title !== state.m.title) $("#mTitle").title = "Listed as: " + state.m.title;
    const tg = $("#mTagline"); tg.textContent = r.summary.tagline || ""; tg.classList.toggle("hidden", !r.summary.tagline);
    // The tidy description above replaces the designer's own text; keep that one click away.
    if (r.summary.description?.length) { $("#about h2").innerHTML = '<button class="btn sm" id="origToggle">Show the designer\'s original text</button>'; $("#origDesc").classList.add("hidden"); $("#origToggle").onclick = () => $("#origDesc").classList.toggle("hidden"); }
    $("#sumRefresh").onclick = (e) => { e.preventDefault(); loadSummary(state, true); };
    $("#sumJson").onclick = (e) => { e.preventDefault(); const pre = $("#sumRaw"); pre.textContent = JSON.stringify(r, null, 2); pre.classList.toggle("hidden"); };
    paintFiles(state);
  } catch (err) {
    if (!alive()) return;
    el.innerHTML = `<div class="block panel">${err.code === "not_signed_in"
      ? `<p>Summaries are written with your ChatGPT plan. <a class="link" href="#/settings">Sign in with ChatGPT</a> to get one. The listing itself is below.</p>`
      : `<p class="error">${esc(err.message)}</p><p style="margin-top:8px"><button class="btn sm" id="sumRetry">Try again</button></p>`}</div>`;
    $("#sumRetry")?.addEventListener("click", () => loadSummary(state, true));
  }
}

const NEEDED = { required: ["Print these", "good"], alternative: ["Pick one", ""], optional: ["Optional", ""], reference: ["For reference", ""] };
const canAdd = () => Boolean(workspaces.list?.length && $("#wsAddAll"));

/** One file row. `q` is its own listing ("site=..&id=.."), which may not be the page's. */
function fileRow(f, n, q) {
  const dt = f.details || {}, bits = [size(f.size), dt.printTime, dt.weightGrams ? dt.weightGrams + " g" : "", dt.needsAms ? "needs AMS" : "", dt.rating ? dt.rating + " rated" : "", f.needsSignIn && !f.unavailable ? "needs a sign-in" : ""].filter(Boolean);
  const tag = NEEDED[n?.needed];
  return `<div class="file"><div class="ext">${esc(f.format || f.kind || "")}</div><div class="info"><div class="name">${esc(f.name || f.note || "File")}${tag ? ` <span class="chip ${tag[1]}">${tag[0]}</span>` : ""}</div>
    ${n?.purpose ? `<div>${esc(n.purpose)}${n.notes ? ` <span class="muted">${esc(n.notes)}</span>` : ""}</div>` : f.name && f.note && !f.unavailable ? `<div class="muted">${esc(f.note)}</div>` : ""}
    ${f.unavailable ? `<div class="muted">Not downloadable: ${esc(f.unavailable)}</div>` : ""}
    ${bits.length ? `<div class="meta">${bits.map(esc).join(" · ")}</div>` : ""}</div>
    ${f.unavailable ? "" : `<div class="row-btns">${canAdd() ? `<button class="btn sm" data-ws-file="${esc(f.id)}" data-ws-q="${esc(q)}" title="Save this file into the chosen workspace">Add</button>` : ""}
    <a class="btn sm" href="browse/api/download?${q}&file=${encodeURIComponent(f.id)}" target="_blank" rel="noopener">${icon("down")} Download</a></div>`}</div>`;
}
const qOf = (site, id) => `site=${site}&id=${encodeURIComponent(id)}`;
function wireFileButtons(state, el) {
  $$("[data-ws-file]", el).forEach((b) => b.onclick = () => {
    const q = new URLSearchParams(b.dataset.wsQ);
    addToWs(state, [{ site: q.get("site"), id: q.get("id"), files: [b.dataset.wsFile] }]);
  });
}

function paintFiles(state) {
  const el = $("#fileList"); if (!el) return;
  if (state.variants?.length) return paintVariants(state);
  if (state.files == null) return;
  if (state.filesError) { el.innerHTML = `<p class="error">${esc(state.filesError)}</p>`; return; }
  if (!state.files.length) { el.innerHTML = '<p class="muted">No files listed.</p>'; return; }
  const order = ["required", "alternative", "optional", "reference", ""];
  const rank = (r) => order.indexOf(r.n?.needed || "") >>> 0;
  const rows = state.files.map((f) => ({ f, n: null }));
  const sections = [["Print profiles", (f) => f.kind === "profile"], ["Model files", (f) => f.kind !== "profile"]];
  el.innerHTML = sections.map(([title, inSection]) => {
    const g = rows.filter((r) => inSection(r.f)).sort((a, b) => rank(a) - rank(b));
    return g.length ? `<h3>${title}</h3><div class="files">${g.map((r) => fileRow(r.f, r.n, state.q)).join("")}</div>` : "";
  }).join("");
  wireFileButtons(state, el);
}

// ---------- variants ----------
// The summary sorts every copy of the model into variants. Picking one shows its photos,
// its own details, its files and its print profiles (each with its files inline).
function profileHtml(p) {
  const facts = [["Printer", p.printer], ["Material", p.material], ["Layer", p.layer_height], ["Time", p.print_time], ["Filament", p.filament_used], ["Plates", p.plates]].filter(([, v]) => v != null && v !== "");
  const q = qOf(p.site, p.model_id);
  return `<div class="profile"><div class="p-head"><b>${esc(p.name)}</b><span class="muted small">on ${esc(SITE[p.site] || p.site)}</span></div>
    ${facts.length ? `<div class="p-facts">${facts.map(([k, v]) => `<span><span class="k">${k}</span> ${esc(v)}</span>`).join("")}</div>` : ""}
    ${p.notes ? `<p class="small">${esc(p.notes)}</p>` : ""}
    ${p.also_fits?.length ? `<p class="muted small">Also works on ${esc(p.also_fits.join(", "))}</p>` : ""}
    ${p.plate_list?.length ? `<div class="plates">${p.plate_list.map((x) => `<figure>${x.picture ? `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(x.picture)}" data-big="${esc(x.picture)}" alt="Plate ${x.index}">` : ""}<figcaption>Plate ${x.index}${x.name ? `: ${esc(x.name)}` : ""}${x.objects?.length ? `<span class="muted"> · ${esc(x.objects.join(", "))}</span>` : ""}</figcaption></figure>`).join("")}</div>` : ""}
    <div class="files">${p.files.map((x) => fileRow(x.file, { ...x, purpose: x.purpose || (x.file.kind === "profile" ? "Opens in Bambu Studio or OrcaSlicer with its settings and plates" : "") }, q)).join("")}</div></div>`;
}
function paintVariants(state) {
  const el = $("#fileList"); if (!el) return;
  const vs = state.variants, v = vs[state.variant] || vs[0];
  $("#files h2").textContent = vs.length > 1 ? `${vs.length} variants` : "Files";
  const jump = $("#toFiles"); if (jump && vs.length > 1) jump.innerHTML = `${icon("down")} Variants and files`;
  const add = $("#wsAddAll"); if (add) add.title = vs.length > 1 ? "The files of the variant shown below" : "The model and print-profile files";
  const order = ["required", "alternative", "optional", "reference", undefined];
  const files = [...v.files].sort((a, b) => (order.indexOf(a.needed) >>> 0) - (order.indexOf(b.needed) >>> 0));
  const rows = (pairs) => pairs.length ? `<dl class="rows">${pairs.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${esc(val)}</dd>`).join("")}</dl>` : "";
  el.innerHTML = `
    ${vs.length > 1 ? `${state.summary?.choosing ? `<p style="margin-bottom:10px">${esc(state.summary.choosing)}</p>` : ""}
      <div class="variant-tabs" role="tablist">${vs.map((x, i) => `<button role="tab" class="btn sm${i === state.variant ? " on" : ""}" data-variant="${i}" aria-selected="${i === state.variant}">${x.recommended ? `${icon("spark")} ` : ""}${esc(x.name)}</button>`).join("")}</div>` : ""}
    <div class="variant">
      ${vs.length > 1 ? `<h3 style="margin-top:0">${esc(v.name)}${v.recommended ? ' <span class="chip good">Start here</span>' : ""}</h3>` : ""}
      ${v.summary ? `<p>${esc(v.summary)}</p>` : ""}${v.best_for ? `<p class="muted small" style="margin-top:4px">Best for: ${esc(v.best_for)}</p>` : ""}
      ${rows(v.details.map((d) => [d.label, d.value]))}
      ${v.hardware.length ? `<h3>Parts to buy</h3>${list(v.hardware)}` : ""}
      ${v.watch_outs.length ? `<div class="callout" style="margin-top:12px"><h3 style="margin-top:0">Watch out</h3>${list(v.watch_outs)}</div>` : ""}
      <p class="muted small" style="margin-top:10px">Posted on ${v.listings.map((l) => `<a class="link" href="${esc(l.url)}" target="_blank" rel="noopener" title="${esc(l.title)}">${esc(SITE[l.site] || l.site)}${l.author ? ` by ${esc(l.author)}` : ""}</a>`).join(", ")}</p>
      ${v.profiles.length ? `<h3>Print profiles</h3>${v.profiles.map(profileHtml).join("")}` : ""}
      ${files.length ? `<h3>Model files</h3><div class="files">${files.map((x) => fileRow(x.file, x, qOf(x.site, x.model_id))).join("")}</div>` : ""}
      ${!files.length && !v.profiles.length ? '<p class="muted">No files listed for this variant.</p>' : ""}
    </div>`;
  $$("[data-variant]", el).forEach((b) => b.onclick = () => {
    state.variant = +b.dataset.variant;
    paintVariants(state);
    setGallery(vs[state.variant].photos);
  });
  $$(".plates img", el).forEach((img) => img.onclick = () => openViewer([{ url: img.dataset.big }], 0));
  wireFileButtons(state, el);
}
/** What "Add files" saves: the chosen variant's downloadable files, per listing. */
function variantBatches(state) {
  const v = state.variants?.[state.variant];
  if (!v) return null;
  const by = new Map();
  const all = [...v.files, ...v.profiles.flatMap((p) => p.files)].filter((x) => !x.file.unavailable);
  // Zip packs only when there is nothing else to add, as the listing's own default does.
  const singles = all.filter((x) => x.file.kind !== "pack");
  for (const x of singles.length ? singles : all) {
    const k = x.site + ":" + x.model_id;
    if (!by.has(k)) by.set(k, { site: x.site, id: x.model_id, files: [] });
    by.get(k).files.push(x.file.id);
  }
  return [...by.values()];
}

// ---------- 3D Studio workspaces ----------
// Files go straight from the model site into the workspace's sources/ folder on the server.
// Inside a workspace they go to that one; outside, you pick which.
const workspaces = { list: null };
function inWorkspace() {
  const out = new Set();
  if (WS && state.open.id === WS) for (const f of state.open.data?.sources || []) if (f.source?.site && f.source?.model_id) out.add(f.source.site + ":" + f.source.model_id);
  return out;
}
async function paintWsBar(state_) {
  // Fetched again each time a model opens, so new workspaces show up and a failed fetch is retried.
  workspaces.list = await state.loadWorkspaces(true);
  const el = $("#wsBar"); if (!el || state_.token !== modelToken || !workspaces.list) return;
  if (WS) {
    const name = workspaces.list.find((w) => w.id === WS)?.name || WS;
    el.innerHTML = `<div class="wsbar"><button class="btn sm primary" id="wsAddAll" title="The model and print-profile files">${icon("plus")}Add files to ${esc(name)}</button></div>`;
  } else {
    if (!workspaces.list.length) { el.innerHTML = `<p class="muted small" style="margin-bottom:10px">No workspaces yet. <a class="link" href="#/">Make one</a> to add these files to it.</p>`; return; }
    const last = store.get("workspace", "");
    el.innerHTML = `<div class="wsbar"><label for="wsPick2">Workspace</label><select id="wsPick2">${workspaces.list.map((w) =>
        `<option value="${esc(w.id)}"${w.id === last ? " selected" : ""}>${esc(w.name)}</option>`).join("")}</select>
      <button class="btn sm" id="wsAddAll" title="The model and print-profile files">Add files to workspace</button></div>`;
    $("#wsPick2").onchange = (e) => store.set("workspace", e.target.value);
  }
  $("#wsAddAll").onclick = () => addToWs(state_);
  paintFiles(state_);
}
async function addToWs(state_, batches) {
  const target = WS || $("#wsPick2")?.value; if (!target) return;
  const ws = workspaces.list.find((w) => w.id === target);
  // No list given: the chosen variant's files, or else every file of this listing.
  batches = batches || variantBatches(state_) || [{ site: state_.site, id: state_.id }];
  if (!batches.length) { toast("This variant has no files to add."); return; }
  const buttons = $$("#wsAddAll, [data-ws-file]"); buttons.forEach((b) => b.disabled = true);
  toast(`Adding to ${ws?.name || target}…`);
  try {
    const added = [], already = [], skipped = [];
    for (const b of batches) {
      const r = await api("browse/api/workspace/add", { body: { site: b.site, id: b.id, workspace: target, files: b.files } });
      added.push(...r.added); already.push(...(r.already || [])); skipped.push(...r.skipped);
    }
    const n = added.length, had = already.length;
    toast(`${n ? `Added ${n} file${n === 1 ? "" : "s"} to ${ws?.name || target}.` : had ? "" : "Nothing was added."}${had ? ` ${had === 1 ? "1 file was" : `${had} files were`} already there, so ${had === 1 ? "it wasn't" : "they weren't"} copied again.` : ""}${skipped.length ? ` Skipped ${skipped.map((x) => `${x.name} (${x.reason})`).join(", ")}.` : ""}`);
    if (WS) state.refreshWorkspace();
    state.loadWorkspaces(true);
  } catch (err) { toast(err.message); }
  finally { buttons.forEach((b) => b.disabled = false); }
}

// ---------- comments ----------
function commentHtml(c) {
  return `<div class="comment"><div class="who"><b>${esc(c.author?.name || "Someone")}</b>${c.created ? " · " + esc(day(c.created)) : ""}${c.rating ? " · " + "★".repeat(Math.round(c.rating)) : ""}${c.likes ? ` · ${c.likes} like${c.likes === 1 ? "" : "s"}` : ""}${c.site ? " · " + esc(SITE[c.site] || c.site) : ""}</div>
    <div class="prose pre">${esc(c.text)}</div>${c.images?.length ? `<div class="cpics">${c.images.map((u) => `<img loading="lazy" src="${esc(u)}" data-big="${esc(u)}" referrerpolicy="no-referrer" alt="Photo from ${esc(c.author?.name || "a maker")}">`).join("")}</div>` : ""}
    ${(c.replies || []).map((r) => `<div class="reply">${commentHtml(r)}</div>`).join("")}${!c.replies?.length && c.replyCount ? `<div class="muted small" style="margin-top:6px">${c.replyCount} replies on the site</div>` : ""}</div>`;
}
async function loadComments(q, cursor) {
  const el = $("#commentList"), token = modelToken;
  $("#loadComments, #moreComments")?.setAttribute("disabled", "");
  try {
    const page = await api("browse/api/comments?" + q + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""));
    if (token !== modelToken) return;
    if (!cursor) el.innerHTML = "";
    $("#commentError")?.remove();
    $("#moreComments")?.parentElement.remove();
    el.insertAdjacentHTML("beforeend", page.items.map(commentHtml).join("") || (cursor ? "" : '<p class="muted">No comments yet.</p>'));
    if (page.next) { el.insertAdjacentHTML("beforeend", '<div class="more"><button class="btn" id="moreComments">More comments</button></div>'); $("#moreComments").onclick = () => loadComments(q, page.next); }
  } catch (err) {
    if (token !== modelToken) return;
    // Leave the button usable, so the same page can be asked for again.
    $("#commentError")?.remove();
    $("#loadComments, #moreComments")?.removeAttribute("disabled");
    el.insertAdjacentHTML("beforeend", `<p class="error" id="commentError">${esc(err.message)}</p>`);
  }
}
document.addEventListener("click", (e) => {
  const img = e.target.closest("img[data-big]"); if (!img) return;
  const all = $$("img[data-big]", img.closest(".cpics"));
  openViewer(all.map((x) => ({ url: x.dataset.big, preview: x.src })), all.indexOf(img));
});

// ---------- sign-ins and settings ----------
async function showSettings() {
  const body = $("#v-settings"); body.innerHTML = '<h1>Sign-ins</h1><p class="muted">Loading…</p>';
  let st; try { st = await api("browse/api/status"); } catch (err) { body.innerHTML = `<h1>Sign-ins</h1><p class="error">${esc(err.message)}</p>`; return; }
  if (route.view !== "settings") return;
  const by = Object.fromEntries(st.sites.map((s) => [s.site, s])), g = st.chatgpt;
  const state = (s) => s.signedIn ? `<span class="chip good">Signed in${s.account ? " as " + esc(s.account) : ""}</span>` : '<span class="chip">Not signed in</span>';
  const line = (s) => `<p class="muted small">${esc(s.note)}</p>${s.lastError ? `<p class="error small">Last problem: ${esc(s.lastError)}</p>` : ""}`;
  body.innerHTML = `<h1>Sign-ins</h1><p class="muted">Sign-ins are kept on this server, so searches, downloads and summaries work everywhere you use it.</p>
    ${g ? `<section><h2>ChatGPT ${g.signedIn ? state(g) : g.apiKeyFallback ? '<span class="chip">Using the server\'s OpenAI key</span>' : state(g)}</h2>
      <p class="muted small">Writes the model summaries, using your ChatGPT plan.</p>
      ${g.signedIn || g.apiKeyFallback ? `<div class="row"><label for="gptModel">Summary model</label><select id="gptModel" style="flex:1"><option>Loading models…</option></select></div><p id="gptModelMsg" class="muted small"></p>` : ""}
      <div class="row"><button id="gptStart" class="btn ${g.signedIn ? "" : "primary"}">Sign in with ChatGPT</button>${g.signedIn ? '<button id="gptOut" class="btn ghost">Sign out</button>' : ""}</div>
      <p class="muted small" style="margin-top:10px">This opens ChatGPT in a new tab. After you approve, that tab tries to open an address starting <code>${esc(g.redirectUri)}</code> and shows an error page. That's expected: copy the whole address from that tab and paste it here.</p>
      <div class="row"><input id="gptUrl" type="url" placeholder="${esc(g.redirectUri)}?code=…" style="flex:1"><button id="gptFinish" class="btn">Finish sign-in</button></div><p id="gptMsg" class="muted small"></p></section>` : ""}
    <section><h2>MakerWorld ${state(by.makerworld)}</h2>${line(by.makerworld)}
      <p class="muted small">Sign in with your Bambu Lab account. Bambu emails you a 6-digit code. Your password is never asked for.</p>
      <div class="row"><input id="mwEmail" type="email" placeholder="Bambu account email" autocomplete="email" style="flex:1"><button id="mwSend" class="btn">Send code</button></div>
      <div class="row"><input id="mwCode" type="text" inputmode="numeric" maxlength="6" placeholder="6-digit code"><button id="mwVerify" class="btn primary">Sign in</button>
      ${by.makerworld.signedIn ? '<button id="mwOut" class="btn ghost">Sign out</button>' : ""}</div><p id="mwMsg" class="muted small"></p></section>
    <section><h2>Thingiverse ${state(by.thingiverse)}</h2>${line(by.thingiverse)}
      ${st.thingiverseOAuth ? `<div class="row"><a class="btn primary" href="browse/auth/thingiverse/start">Sign in with Thingiverse</a></div>` : ""}
      <p class="muted small" style="margin-top:10px">Or paste the App Token from your app at thingiverse.com/developers. ${st.thingiverseOAuth ? "" : `To use a sign-in button instead, set the app's callback URL to <code>${esc(st.callbackUrl)}</code> and give this service the app's client id and secret.`}</p>
      <div class="row"><input id="tvToken" type="password" placeholder="Thingiverse App Token" style="flex:1"><button id="tvSave" class="btn">Save token</button>
      ${by.thingiverse.signedIn ? '<button id="tvOut" class="btn ghost">Sign out</button>' : ""}</div><p id="tvMsg" class="muted small"></p></section>
    <section><h2>Printables ${by.printables.signedIn ? state(by.printables) : '<span class="chip good">No sign-in needed</span>'}</h2>${line(by.printables)}</section>`;
  const act = (btn, msgEl, fn) => { $(btn).onclick = async () => { $(btn).disabled = true; $(msgEl).className = "muted small"; $(msgEl).textContent = "Working…";
    try { $(msgEl).textContent = await fn(); $(msgEl).className = "okc small"; } catch (err) { $(msgEl).textContent = err.message; $(msgEl).className = "error small"; } $(btn).disabled = false; }; };
  const again = (ms) => setTimeout(() => route.view === "settings" && showSettings(), ms);
  act("#mwSend", "#mwMsg", async () => (await api("browse/api/makerworld/send-code", { body: { email: $("#mwEmail").value } })).message);
  act("#mwVerify", "#mwMsg", async () => { const r = await api("browse/api/makerworld/verify", { body: { email: $("#mwEmail").value, code: $("#mwCode").value } }); again(800); return "Signed in as " + r.account; });
  act("#tvSave", "#tvMsg", async () => { const r = await api("browse/api/thingiverse/token", { body: { token: $("#tvToken").value } }); again(800); return "Saved (" + r.account + ")"; });
  if (g) {
    $("#gptStart").onclick = async () => {
      const w = window.open("", "_blank"); if (w) w.opener = null;
      try { const r = await api("browse/api/chatgpt/start", { body: {} }); if (w) w.location = r.url; else location.href = r.url; $("#gptMsg").textContent = "Approve in the new tab, then paste the address here."; }
      catch (err) { w?.close(); $("#gptMsg").textContent = err.message; $("#gptMsg").className = "error small"; }
    };
    act("#gptFinish", "#gptMsg", async () => { const r = await api("browse/api/chatgpt/finish", { body: { url: $("#gptUrl").value } }); again(800); return "Signed in as " + r.account; });
    if ($("#gptModel")) loadModels();
    if ($("#gptOut")) act("#gptOut", "#gptMsg", async () => { await api("browse/api/signout", { body: { site: "chatgpt" } }); again(500); return "Signed out"; });
  }
  if ($("#mwOut")) act("#mwOut", "#mwMsg", async () => { await api("browse/api/signout", { body: { site: "makerworld" } }); again(500); return "Signed out"; });
  if ($("#tvOut")) act("#tvOut", "#tvMsg", async () => { await api("browse/api/signout", { body: { site: "thingiverse" } }); again(500); return "Signed out"; });
}
async function loadModels() {
  const sel = $("#gptModel"), msg = $("#gptModelMsg");
  try {
    const r = await api("browse/api/chatgpt/models");
    sel.innerHTML = `<option value="">Automatic${r.auto ? " (" + esc(r.auto) + ")" : ""}</option>` + r.models.map((m) => `<option value="${esc(m)}"${m === r.selected ? " selected" : ""}>${esc(m)}</option>`).join("");
    if (r.fixedBy === "env") { sel.disabled = true; msg.textContent = "Fixed by the server's MODEL_SEARCH_SUMMARY_MODEL setting."; return; }
    if (!r.models.length) msg.textContent = "Your sign-in didn't list any models.";
    sel.onchange = async () => {
      msg.className = "muted small"; msg.textContent = "Saving…";
      try { await api("browse/api/chatgpt/models", { body: { model: sel.value } }); msg.className = "okc small"; msg.textContent = "Saved. The website and the MCP both use it for new summaries."; }
      catch (err) { msg.className = "error small"; msg.textContent = err.message; }
    };
  } catch (err) { sel.innerHTML = "<option>Couldn't load models</option>"; msg.className = "error small"; msg.textContent = err.message; }
}

// ---------- moving between views ----------
/** ctx: { kind: "find" | "saved" | "settings", base, ws, rest } from the router. */
export function show(ctx) {
  const parts = ctx.rest;
  const view = ctx.kind === "saved" ? "saved" : ctx.kind === "settings" ? "settings" : parts[0] === "m" && parts[2] ? "model" : "search";
  const base = ctx.kind === "find" ? ctx.base : "#/browse";
  let from = route.view === "saved" ? "#/saved" : route.view === "search" && route.q ? `${B}/s/${encodeURIComponent(route.q)}` : route.view === "model" && route.keepFrom ? route.from : "";
  if (base !== B) {
    // Another workspace, or in and out of one: links start somewhere else, so start the search afresh.
    B = base; from = from === "#/saved" ? from : "";
    Object.assign(search, { key: "", q: "", next: null, total: 0 }); shown = []; groupOf = new Map(); matchCtl?.abort();
    $("#results").innerHTML = ""; $("#more").innerHTML = ""; $("#q").value = "";
  }
  WS = ctx.kind === "find" ? ctx.ws : null;
  Object.assign(route, { view, q: view === "search" && parts[0] === "s" ? parts.slice(1).join("/") : "", from, keepFrom: false });
  paintMergeBar();
  for (const v of ["search", "model", "saved", "settings"]) $("#v-" + v).classList.toggle("hidden", v !== view);
  const wsName = WS ? state.workspaces.list?.find((w) => w.id === WS)?.name || state.open.data?.name : null;
  // Inside a workspace the step bar already says this is Find, so the big heading is left out.
  $(".hero").classList.toggle("bare", Boolean(wsName));
  let title = WS ? "Find" : "Browse";
  if (view === "model") { modelView(parts[1], parts[2]); }
  else if (view === "saved") { showSaved(); title = "Saved"; }
  else if (view === "settings") { showSettings(); title = "Sign-ins"; }
  else if (route.q) { $("#q").value = route.q; runSearch(route.q); title = route.q; }
  else { modelToken++; showHome(); if (!("ontouchstart" in window)) $("#q").focus({ preventScroll: true }); }
  if (view !== "model") document.title = `${title} · 3D Studio`;
}
/** Another screen is showing now. */
export function hide() { route.view = ""; modelToken++; paintMergeBar(); }
/** A model's page opens at its top; the lists come back where you left them. */
export const keepsScroll = () => route.view !== "model";

function modelView(site, id) {
  if (!SITE[site]) { $("#v-model").innerHTML = '<div class="empty">That model link isn\'t one this page knows.</div>'; return; }
  document.title = (known.get(site + ":" + id)?.title || "Model") + " · 3D Studio";
  showModel(site, id).then(() => { const m = details.get(site + ":" + id); if (m && route.view === "model") document.title = m.title + " · 3D Studio"; });
}

document.addEventListener("keydown", (e) => {
  if (!route.view || viewerOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
  if (typing) { if (e.key === "Escape") document.activeElement.blur(); return; }
  if (e.key === "/" && route.view === "search") { e.preventDefault(); $("#q").focus(); $("#q").select(); }
  else if (route.view === "model" && gallery.pics.length > 1 && (e.key === "ArrowRight" || e.key === "ArrowLeft")) galleryGo(gallery.at + (e.key === "ArrowRight" ? 1 : -1));
});
