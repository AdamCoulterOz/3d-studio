// Draws a sliced plate's printed lines in 3D with WebGL 2: the slice preview's picture.
//
// The lines come as the 24-byte records lib/gcode.js makes. Each is drawn once per record (instancing) as a
// low bar with sloped sides, built in the vertex shader, so a million lines cost 24 MB and not ten times that.
// Records are in print order, which makes "up to this layer" a matter of how many to draw.

import { RECORD } from "./gcode.js";

const VERTEX = `#version 300 es
precision highp float;
layout(location=0) in vec4 corner;   // along (0 or 1), across (-1..1 of half the width), down (0 or 1 of the height), which face
layout(location=1) in vec4 ends;     // x1 y1 x2 y2
layout(location=2) in float top;
layout(location=3) in vec4 meta;     // width, height, tool, kind (bytes)
uniform mat4 view;
uniform vec3 toolColour[32];
uniform vec3 kindColour[16];
uniform float toolOn[32];
uniform float kindOn[16];
uniform float byKind;
out vec3 colour;
out vec3 normal;
void main() {
  int tool = int(meta.z), kind = int(meta.w);
  if (toolOn[min(tool, 31)] < 0.5 || kindOn[min(kind, 15)] < 0.5) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec2 d = ends.zw - ends.xy;
  float len = length(d), w = meta.x * 0.01, h = meta.y * 0.005;
  vec2 dir = len > 1e-6 ? d / len : vec2(1.0, 0.0), side = vec2(-dir.y, dir.x);
  // A little past each end, so lines that meet at a corner leave no gap.
  vec2 at = mix(ends.xy, ends.zw, corner.x) + dir * (corner.x * 2.0 - 1.0) * w * 0.25 + side * corner.y * w * 0.5;
  gl_Position = view * vec4(at, top - corner.z * h, 1.0);
  normal = corner.w == 0.0 ? vec3(0.0, 0.0, 1.0) : normalize(vec3(side * corner.w * h, w * 0.25));
  vec3 own = toolColour[min(tool, 31)];
  // Supports and the prime tower are a shade darker than the part in the same filament, so they read as not the part.
  if (kind >= 6 && kind <= 8) own *= 0.78;
  // A black filament still has to show its shape: nothing is darker than a deep grey.
  colour = mix(own * 0.82 + 0.14, kindColour[min(kind, 15)], byKind);
}`;
const FRAGMENT = `#version 300 es
precision mediump float;
in vec3 colour;
in vec3 normal;
uniform vec3 light;
out vec4 result;
void main() {
  float lit = 0.5 + 0.5 * max(dot(normalize(normal), light), 0.0);
  result = vec4(colour * lit, 1.0);
}`;
const FLAT_VERTEX = `#version 300 es
layout(location=0) in vec3 at;
uniform mat4 view;
void main() { gl_Position = view * vec4(at, 1.0); }`;
const FLAT_FRAGMENT = `#version 300 es
precision mediump float;
uniform vec4 tint;
out vec4 result;
void main() { result = tint; }`;

// The bar's cross-section: a flat top half the width wide, and a slope down to each edge.
function template() {
  const corners = [], index = [];
  const face = (acrossA, downA, acrossB, downB, which) => {
    const first = corners.length / 4;
    for (const along of [0, 1]) { corners.push(along, acrossA, downA, which, along, acrossB, downB, which); }
    index.push(first, first + 1, first + 2, first + 2, first + 1, first + 3);
  };
  face(-0.5, 0, 0.5, 0, 0); face(-1, 1, -0.5, 0, -1); face(0.5, 0, 1, 1, 1);
  return { corners: new Float32Array(corners), index: new Uint8Array(index) };
}

function program(gl, vertex, fragment) {
  const p = gl.createProgram();
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const s = gl.createShader(kind); gl.shaderSource(s, source); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || "The 3D view couldn't start.");
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || "The 3D view couldn't start.");
  return p;
}

// 4x4 matrices in column order, as WebGL takes them.
const multiply = (a, b) => { const o = new Float32Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]; return o; };
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** The camera's place and matrix for an orbit about `target`: `turn` about Z, `tilt` down from straight above. */
export function camera({ target, turn, tilt, distance }, aspect) {
  const t = Math.max(0.001, Math.min(Math.PI - 0.001, tilt));
  const eye = [target[0] + distance * Math.sin(t) * Math.sin(turn), target[1] - distance * Math.sin(t) * Math.cos(turn), target[2] + distance * Math.cos(t)];
  const back = unit(sub(eye, target));
  // Straight above, "up" on the screen is the far side of the plate.
  const right = unit(cross(Math.sin(t) < 0.01 ? [-Math.sin(turn), Math.cos(turn), 0] : [0, 0, 1], back)), up = cross(back, right);
  const look = new Float32Array([right[0], up[0], back[0], 0, right[1], up[1], back[1], 0, right[2], up[2], back[2], 0, -dot(right, eye), -dot(up, eye), -dot(back, eye), 1]);
  const near = Math.max(0.5, distance / 100), far = distance * 10 + 2000, f = 1 / Math.tan(FOV / 2);
  const lens = new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]);
  return { matrix: multiply(lens, look), eye, right, up };
}
const FOV = 32 * Math.PI / 180;
const rgb = (hex) => { const m = /^#?([0-9a-f]{6})/i.exec(hex || ""); const n = m ? parseInt(m[1], 16) : 0x8a8a83; return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };

/**
 * Starts the picture on a canvas. Returns what the page drives it with:
 *   lines(buffer, count)       the records to draw
 *   range(first, count)        which run of them shows
 *   colours({tools, kinds})    hex colours by tool and by kind
 *   show({tools, kinds, byKind})  which are on, and which colouring
 *   bed(width, depth)          the plate under the print
 *   frame(box, height)         point the camera at the print; home() goes back to that; above() looks straight down
 *   stop()
 */
export function start(canvas) {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: true });
  if (!gl) throw new Error("This browser can't draw the 3D preview (it needs WebGL 2).");
  const draw = program(gl, VERTEX, FRAGMENT), flat = program(gl, FLAT_VERTEX, FLAT_FRAGMENT);
  const where = (p, name) => gl.getUniformLocation(p, name);
  const shape = template();

  const bars = gl.createVertexArray(); gl.bindVertexArray(bars);
  const cornerBuffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer); gl.bufferData(gl.ARRAY_BUFFER, shape.corners, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
  const indexBuffer = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, shape.index, gl.STATIC_DRAW);
  const lineBuffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer);
  for (const at of [1, 2, 3]) { gl.enableVertexAttribArray(at); gl.vertexAttribDivisor(at, 1); }
  const bedArray = gl.createVertexArray(); gl.bindVertexArray(bedArray);
  const bedBuffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bedBuffer);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);

  let total = 0, first = 0, count = 0, bedLines = 0, queued = 0, alive = true, home = null;
  const view = { target: [128, 128, 0], turn: -0.6, tilt: 1.05, distance: 500 };
  const toolColour = new Float32Array(96).fill(0.54), kindColour = new Float32Array(48).fill(0.54), toolOn = new Float32Array(32).fill(1), kindOn = new Float32Array(16).fill(1);
  let byKind = 0;

  const paint = () => {
    queued = 0; if (!alive) return;
    const ratio = Math.min(2, devicePixelRatio || 1), w = Math.max(1, Math.round(canvas.clientWidth * ratio)), h = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    const cam = camera(view, w / h);
    if (bedLines) {
      gl.useProgram(flat); gl.uniformMatrix4fv(where(flat, "view"), false, cam.matrix); gl.bindVertexArray(bedArray);
      const dark = matchMedia("(prefers-color-scheme: dark)").matches;
      gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniform4fv(where(flat, "tint"), dark ? [1, 1, 1, 0.05] : [0, 0, 0, 0.05]); gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.uniform4fv(where(flat, "tint"), dark ? [1, 1, 1, 0.16] : [0, 0, 0, 0.16]); gl.drawArrays(gl.LINES, 6, bedLines);
      gl.disable(gl.BLEND);
    }
    if (count > 0) {
      gl.useProgram(draw); gl.bindVertexArray(bars); gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer);
      const from = first * RECORD;
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, RECORD, from); gl.vertexAttribPointer(2, 1, gl.FLOAT, false, RECORD, from + 16); gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, false, RECORD, from + 20);
      gl.uniformMatrix4fv(where(draw, "view"), false, cam.matrix);
      gl.uniform3fv(where(draw, "toolColour"), toolColour); gl.uniform3fv(where(draw, "kindColour"), kindColour);
      gl.uniform1fv(where(draw, "toolOn"), toolOn); gl.uniform1fv(where(draw, "kindOn"), kindOn); gl.uniform1f(where(draw, "byKind"), byKind);
      // Lit from over the viewer's shoulder, so the picture reads the same from every side.
      gl.uniform3fv(where(draw, "light"), unit([cam.eye[0] - view.target[0] + cam.right[0] * view.distance * 0.4, cam.eye[1] - view.target[1] + cam.right[1] * view.distance * 0.4, Math.abs(cam.eye[2] - view.target[2]) + view.distance * 0.9]));
      gl.drawElementsInstanced(gl.TRIANGLES, shape.index.length, gl.UNSIGNED_BYTE, 0, count);
    }
    gl.bindVertexArray(null);
  };
  const redraw = () => { if (!queued && alive) queued = requestAnimationFrame(paint); };

  // One finger or the left button turns; two fingers, the right button or Shift moves and zooms; the wheel zooms.
  const fingers = new Map();
  let pinch = 0;
  const pan = (dx, dy) => {
    const cam = camera(view, 1), step = 2 * view.distance * Math.tan(FOV / 2) / Math.max(1, canvas.clientHeight);
    for (let i = 0; i < 3; i++) view.target[i] += (-cam.right[i] * dx + cam.up[i] * dy) * step;
  };
  const zoom = (factor) => { view.distance = Math.max(5, Math.min(5000, view.distance * factor)); };
  const down = (e) => { fingers.set(e.pointerId, { x: e.clientX, y: e.clientY, moves: e.button > 0 || e.shiftKey }); canvas.setPointerCapture(e.pointerId); pinch = 0; e.preventDefault(); };
  const move = (e) => {
    const f = fingers.get(e.pointerId); if (!f) return;
    const dx = e.clientX - f.x, dy = e.clientY - f.y; f.x = e.clientX; f.y = e.clientY;
    if (fingers.size >= 2) {
      const [a, b] = [...fingers.values()], gap = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch > 0 && gap > 0) zoom(pinch / gap);
      pinch = gap; pan(dx / 2, dy / 2);
    } else if (f.moves) pan(dx, dy);
    else { view.turn -= dx * 0.008; view.tilt = Math.max(0.001, Math.min(Math.PI - 0.001, view.tilt - dy * 0.008)); }
    redraw();
  };
  const up = (e) => { fingers.delete(e.pointerId); pinch = 0; };
  const wheel = (e) => { e.preventDefault(); zoom(Math.exp(Math.max(-1, Math.min(1, e.deltaY * (e.deltaMode ? 0.05 : 0.002))))); redraw(); };
  const menu = (e) => e.preventDefault();
  canvas.addEventListener("pointerdown", down); canvas.addEventListener("pointermove", move); canvas.addEventListener("pointerup", up); canvas.addEventListener("pointercancel", up);
  canvas.addEventListener("wheel", wheel, { passive: false }); canvas.addEventListener("contextmenu", menu);
  const sized = new ResizeObserver(redraw); sized.observe(canvas);
  const scheme = matchMedia("(prefers-color-scheme: dark)"); scheme.addEventListener("change", redraw);

  return {
    lines(buffer, n) { gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer); gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(buffer, 0, n * RECORD), gl.STATIC_DRAW); total = n; first = 0; count = n; redraw(); },
    range(from, n) { first = Math.max(0, Math.min(total, from)); count = Math.max(0, Math.min(total - first, n)); redraw(); },
    colours({ tools = [], kinds = [] }) {
      tools.forEach((hex, i) => { if (i < 32) toolColour.set(rgb(hex), i * 3); }); kinds.forEach((hex, i) => { if (i < 16) kindColour.set(rgb(hex), i * 3); });
      redraw();
    },
    show({ tools, kinds, byKind: mode }) {
      if (tools) { toolOn.fill(1); tools.forEach((on, i) => { if (i < 32) toolOn[i] = on ? 1 : 0; }); }
      if (kinds) { kindOn.fill(1); kinds.forEach((on, i) => { if (i < 16) kindOn[i] = on ? 1 : 0; }); }
      if (mode !== undefined) byKind = mode ? 1 : 0;
      redraw();
    },
    bed(width, depth) {
      const points = [0, 0, 0, width, 0, 0, width, depth, 0, 0, 0, 0, width, depth, 0, 0, depth, 0].map((v, i) => i % 3 === 2 ? -0.05 : v);
      const line = (x1, y1, x2, y2) => points.push(x1, y1, -0.03, x2, y2, -0.03);
      const step = width > 600 || depth > 600 ? 50 : 10;
      for (let x = 0; x <= width + 0.01; x += step) line(Math.min(x, width), 0, Math.min(x, width), depth);
      for (let y = 0; y <= depth + 0.01; y += step) line(0, Math.min(y, depth), width, Math.min(y, depth));
      line(width, 0, width, depth); line(0, depth, width, depth);
      gl.bindBuffer(gl.ARRAY_BUFFER, bedBuffer); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(points), gl.STATIC_DRAW);
      bedLines = points.length / 3 - 6; redraw();
    },
    frame(box, height) {
      const size = Math.max(box[2] - box[0], box[3] - box[1], height, 10);
      home = { target: [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2, height / 2], turn: -0.6, tilt: 1.05, distance: size * 0.85 / Math.tan(FOV / 2) * Math.max(1, canvas.clientHeight / Math.max(1, canvas.clientWidth)) };
      this.home();
    },
    home() { if (home) Object.assign(view, { ...home, target: [...home.target] }); redraw(); },
    above() { if (home) Object.assign(view, { ...home, target: [...home.target], turn: 0, tilt: 0.001 }); redraw(); },
    redraw,
    stop() {
      alive = false; cancelAnimationFrame(queued); sized.disconnect(); scheme.removeEventListener("change", redraw);
      canvas.removeEventListener("pointerdown", down); canvas.removeEventListener("pointermove", move); canvas.removeEventListener("pointerup", up); canvas.removeEventListener("pointercancel", up);
      canvas.removeEventListener("wheel", wheel); canvas.removeEventListener("contextmenu", menu);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
