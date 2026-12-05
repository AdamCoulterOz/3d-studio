// The big photo viewer: one picture at a time, full screen. Arrow keys, the
// mouse wheel, swipes and the thumbnails all move through the pictures.

import { $, $$, esc, icon } from "../lib.js";

const lb = { el: null, pics: [], at: 0, onMove: null };
export const viewerOpen = () => !!lb.el;

export function openViewer(pics, at = 0, onMove) {
  closeViewer();
  Object.assign(lb, { pics, at, onMove });
  const el = lb.el = document.createElement("div"); el.className = "lb"; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", "Photos");
  el.innerHTML = `<div class="lb-bar"><span id="lbPos"></span><span class="cap" id="lbCap"></span><a class="lbb" id="lbOpen" target="_blank" rel="noopener" title="Open the original picture">${icon("out")}</a><button id="lbClose" title="Close (Esc)">${icon("x")}</button></div>
    <div class="lb-track" id="lbTrack">${pics.map((p, i) => `<div class="lb-slide"><img data-src="${esc(p.url)}" alt="${esc(p.caption || "Photo " + (i + 1))}" referrerpolicy="no-referrer"></div>`).join("")}</div>
    ${pics.length > 1 ? `<button class="side prev" title="Previous (left arrow)">${icon("left")}</button><button class="side next" title="Next (right arrow)">${icon("right")}</button>
    <div class="lb-thumbs">${pics.map((p, i) => `<button data-i="${i}"><img loading="lazy" src="${esc(p.preview || p.url)}" data-full="${esc(p.url)}" alt="" referrerpolicy="no-referrer"></button>`).join("")}</div>` : ""}`;
  document.body.appendChild(el); document.body.style.overflow = "hidden";
  const track = $("#lbTrack");
  $("#lbClose").onclick = closeViewer;
  $(".side.prev", el)?.addEventListener("click", () => viewerGo(lb.at - 1));
  $(".side.next", el)?.addEventListener("click", () => viewerGo(lb.at + 1));
  $$(".lb-thumbs button", el).forEach((b) => b.onclick = () => viewerGo(+b.dataset.i));
  // Clicking the dark space around a picture closes the viewer.
  track.onclick = (e) => { if (e.target.classList.contains("lb-slide")) closeViewer(); };
  // Swipes and sideways scrolling move the track natively; follow along.
  track.onscroll = () => { const i = Math.round(track.scrollLeft / track.clientWidth); if (i !== lb.at) viewerShow(i); };
  // An up/down wheel steps through the pictures, one per notch.
  let wheelAt = 0;
  el.addEventListener("wheel", (e) => {
    if (e.target.closest(".lb-thumbs") || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    e.preventDefault();
    if (Math.abs(e.deltaY) < 8 || Date.now() - wheelAt < 110) return;
    wheelAt = Date.now(); viewerGo(lb.at + (e.deltaY > 0 ? 1 : -1));
  }, { passive: false });
  viewerGo(at); $("#lbClose").focus();
}
function viewerGo(i) {
  if (!lb.el) return;
  i = Math.max(0, Math.min(lb.pics.length - 1, i));
  const track = $("#lbTrack"); track.scrollTo({ left: i * track.clientWidth, behavior: "instant" });
  viewerShow(i);
}
function viewerShow(i) {
  lb.at = i;
  // Only fetch the picture on screen and its neighbours.
  $$(".lb-slide img", lb.el).forEach((img, n) => { if (Math.abs(n - i) <= 2 && !img.src) img.src = img.dataset.src; });
  $("#lbPos").textContent = `${i + 1} / ${lb.pics.length}`; $("#lbCap").textContent = lb.pics[i].caption || ""; $("#lbOpen").href = lb.pics[i].url;
  $$(".lb-thumbs button", lb.el).forEach((b, n) => { b.classList.toggle("on", n === i); if (n === i) b.scrollIntoView({ block: "nearest", inline: "center" }); });
  lb.onMove?.(i);
}
export function closeViewer() { if (!lb.el) return; lb.el.remove(); lb.el = null; document.body.style.overflow = ""; }
addEventListener("resize", () => lb.el && viewerGo(lb.at));
addEventListener("hashchange", closeViewer);
// Keys go to the viewer first while it is open.
document.addEventListener("keydown", (e) => {
  if (!lb.el) return;
  if (e.key === "Escape") closeViewer();
  else if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === " ") viewerGo(lb.at + 1);
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") viewerGo(lb.at - 1);
  else if (e.key === "Home") viewerGo(0);
  else if (e.key === "End") viewerGo(lb.pics.length - 1);
  else return;
  e.preventDefault(); e.stopImmediatePropagation();
}, true);
