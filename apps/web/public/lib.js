// Small helpers every screen uses.

export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => [...el.querySelectorAll(s)];
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const icon = (n) => `<svg class="i"><use href="#i-${n}"/></svg>`;
export const num = (n) => n == null ? "" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "k" : String(n);
export const day = (s) => { const d = new Date(s); return isNaN(d) ? "" : d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }); };
export const size = (n) => !n ? "" : n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
export const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** "5 min ago", "yesterday", or the date. */
export function ago(s) {
  const d = new Date(s); if (isNaN(d)) return "";
  const mins = Math.round((Date.now() - d) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)} h ago`;
  if (mins < 48 * 60) return "yesterday";
  if (mins < 7 * 24 * 60) return `${Math.round(mins / 1440)} days ago`;
  return day(s);
}
export const clock = (s) => { const d = new Date(s); return isNaN(d) ? "" : d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); };
export function duration(minutes) {
  if (minutes == null || isNaN(minutes)) return "";
  const m = Math.max(0, Math.round(minutes));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

/**
 * Calls one of the apps' APIs. path starts with the app's name: "workspace/api/workspaces".
 * A body makes it a POST. Every app checks one of these headers on changes, so another
 * site open in the same browser can't make them.
 */
export async function api(path, opts = {}) {
  const init = { headers: { "x-studio": "1", "x-requested-with": "model-search" }, credentials: "same-origin", cache: "no-store", signal: opts.signal };
  if (opts.body !== undefined) {
    init.method = "POST";
    if (opts.raw) init.body = opts.body;
    else { init.headers["content-type"] = "application/json"; init.body = JSON.stringify(opts.body); }
  }
  let res;
  try { res = await fetch(path, init); } catch (err) { if (err.name === "AbortError") throw err; throw new Error("Couldn't reach the server. Check your connection and try again."); }
  const json = (res.headers.get("content-type") || "").includes("json");
  const data = json ? await res.json().catch(() => ({})) : {};
  // Signed out: lab-app answers 401 with where to sign in.
  if (res.status === 401 && (data.error === "sign_in_required" || !json)) { signIn(data.sign_in); throw Object.assign(new Error("You need to sign in again."), { status: 401 }); }
  if (!res.ok) {
    const e = new Error(data.message || (typeof data.error === "string" && data.error !== "not found" ? data.error : "") || (res.status === 404 ? "Not found." : res.statusText || "Something went wrong."));
    e.code = data.code || (typeof data.error === "string" ? data.error : undefined); e.status = res.status;
    throw e;
  }
  return data;
}

// Signed out: send the browser through the site's sign-in and back to this screen.
// The address after the # doesn't survive that trip, so it is kept here and put back on return.
// Once per minute at most, so a broken sign-in can't loop.
function signIn(start) {
  let last = 0; try { last = +sessionStorage.getItem("signin") || 0; } catch {}
  if (Date.now() - last < 60000) return;
  try { sessionStorage.setItem("signin", String(Date.now())); sessionStorage.setItem("signin-hash", location.hash); } catch {}
  const to = typeof start === "string" && /^\/[a-z0-9/_-]*$/i.test(start) ? start : "/oauth2/start";
  location.href = `${to}?rd=${encodeURIComponent(location.pathname)}`;
}
/** Run once when the page loads: go back to the screen a sign-in interrupted. */
export function afterSignIn() {
  try {
    const hash = sessionStorage.getItem("signin-hash"); sessionStorage.removeItem("signin-hash");
    if (hash && (!location.hash || location.hash === "#/")) history.replaceState(null, "", hash);
  } catch {}
}

let toastTimer;
export function toast(text) {
  $(".toast")?.remove();
  if (!text) return;
  const t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); t.textContent = text; document.body.appendChild(t);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.remove(), 4500);
}

/** A steady colour for a workspace, from its ID. */
export function hue(id) { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }

export const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
export const wsFile = (id, path, view) => `workspace/api/w/${id}/file?path=${encodeURIComponent(path)}${view ? "&view=1" : ""}`;

/**
 * Makes a screen's stage fill the window between the bars: under the top bar and the step bar, or above the
 * step bar on a phone, where it sits at the bottom. Returns a function that stops following them.
 */
export function fillWindow(stage) {
  const fit = () => {
    const top = $(".top")?.getBoundingClientRect(), steps = $(".steps"), bar = steps && !steps.hidden ? steps.getBoundingClientRect() : null;
    const below = bar && getComputedStyle(steps).position === "fixed";
    stage.style.top = Math.max(0, Math.round(Math.max(top ? top.bottom : 0, bar && !below ? bar.bottom : 0))) + "px";
    stage.style.bottom = (below ? Math.round(innerHeight - bar.top) : 0) + "px";
  };
  fit(); addEventListener("resize", fit);
  const sizes = new ResizeObserver(fit); for (const bar of $$(".top, .steps")) sizes.observe(bar);
  return () => { sizes.disconnect(); removeEventListener("resize", fit); };
}
