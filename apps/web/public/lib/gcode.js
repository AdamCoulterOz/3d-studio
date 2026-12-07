// Turns a sliced plate's G-code into the lines it prints, for the slice preview.
//
// Each printed line (an extruding move) becomes one record of 24 bytes:
//   x1, y1, x2, y2, z   five 32-bit floats, in millimetres (z is the top of the layer)
//   width               one byte, in 0.01 mm
//   height              one byte, in 0.005 mm
//   tool                one byte: which filament prints it, from 0
//   kind                one byte: an index into KINDS
// Records are in print order, so a layer is one run of them: `layers` gives each layer's z and first record.
// Moves that print nothing (travel, wipes, retractions) and the printer's own start and end routine are left out.
//
// Understands the comments Bambu Studio and OrcaSlicer write, in both spellings:
//   ; CHANGE_LAYER / ;LAYER_CHANGE     ; Z_HEIGHT: 0.2 / ;Z:0.2     ; LAYER_HEIGHT: 0.2 / ;HEIGHT:0.2
//   ; FEATURE: Outer wall / ;TYPE:Outer wall     ; LINE_WIDTH: 0.42 / ;WIDTH:0.42

export const RECORD = 24;
export const KINDS = ["Outer wall", "Inner wall", "Infill", "Solid infill", "Top and bottom", "Bridge", "Support", "Support interface", "Prime tower", "Skirt and brim", "Other"];
const KIND = { outer: 0, inner: 1, infill: 2, solid: 3, skin: 4, bridge: 5, support: 6, interface: 7, tower: 8, brim: 9, other: 10, skip: -1 };

/** Which kind a slicer's feature name is. */
export function kindOf(name) {
  const n = name.trim().toLowerCase();
  if (n === "custom") return KIND.skip;                                   // the printer's own routine: purge lines, wipes
  if (n.includes("prime tower") || n.includes("wipe tower")) return KIND.tower;
  if (n.includes("support")) return n.includes("interface") || n.includes("transition") ? KIND.interface : KIND.support;
  if (n.includes("skirt") || n.includes("brim")) return KIND.brim;
  if (n.includes("bridge") || n.includes("overhang")) return KIND.bridge;
  if (n.includes("outer wall") || n.includes("external perimeter")) return KIND.outer;
  if (n.includes("wall") || n.includes("perimeter") || n.includes("shell")) return KIND.inner;
  if (n.includes("top surface") || n.includes("bottom surface") || n.includes("ironing")) return KIND.skin;
  if (n.includes("solid infill")) return KIND.solid;
  if (n.includes("infill") || n.includes("gap")) return KIND.infill;
  return KIND.other;
}

const WORD = /([A-Za-z])\s*(-?\d*\.?\d+(?:[eE][-+]?\d+)?)/g;
const NOTE = /^;\s*([A-Za-z_ ]+?)\s*:\s*(.*)$/;

/** A parser you feed text to in pieces (each piece must end at a line end), then finish(). */
export function parser() {
  let buffer = new ArrayBuffer(RECORD * 65536), floats = new Float32Array(buffer), bytes = new Uint8Array(buffer), count = 0;
  const layers = [];
  let x = 0, y = 0, e = 0, absolute = true, absoluteE = true, tool = 0, kind = KIND.other, width = 0.42, height = 0.2, z = 0, started = false;
  const used = new Set(), box = [Infinity, Infinity, -Infinity, -Infinity];

  const add = (x1, y1, x2, y2) => {
    if (count * RECORD >= buffer.byteLength) {
      const bigger = new ArrayBuffer(buffer.byteLength * 2);
      new Uint8Array(bigger).set(bytes); buffer = bigger; floats = new Float32Array(buffer); bytes = new Uint8Array(buffer);
    }
    const f = count * 6, b = count * RECORD + 20;
    floats[f] = x1; floats[f + 1] = y1; floats[f + 2] = x2; floats[f + 3] = y2; floats[f + 4] = z;
    bytes[b] = Math.max(1, Math.min(255, Math.round(width * 100))); bytes[b + 1] = Math.max(1, Math.min(255, Math.round(height * 200)));
    bytes[b + 2] = tool; bytes[b + 3] = kind;
    count++; used.add(tool);
    if (x1 < box[0]) box[0] = x1; if (x2 < box[0]) box[0] = x2; if (y1 < box[1]) box[1] = y1; if (y2 < box[1]) box[1] = y2;
    if (x1 > box[2]) box[2] = x1; if (x2 > box[2]) box[2] = x2; if (y1 > box[3]) box[3] = y1; if (y2 > box[3]) box[3] = y2;
  };

  const note = (line) => {
    const m = NOTE.exec(line); if (!m) return;
    const key = m[1].trim().toUpperCase().replace(/ /g, "_"), value = m[2].trim(), number = parseFloat(value);
    if (key === "FEATURE" || key === "TYPE") kind = kindOf(value);
    else if (key === "LINE_WIDTH" || key === "WIDTH") { if (number > 0) width = number; }
    else if (key === "LAYER_HEIGHT" || key === "HEIGHT") { if (number > 0) height = number; }
    else if (key === "Z_HEIGHT" || key === "Z") {
      if (!(number >= 0)) return;
      z = number; started = true;
      // One layer per height. A height the print comes back to (printing object by object) joins the new run.
      if (!layers.length || layers[layers.length - 1].first !== count) layers.push({ z, first: count });
      else layers[layers.length - 1].z = z;
    }
  };

  const move = (code, line) => {
    let nx = x, ny = y, ne = null, i = null, j = null, hasXY = false;
    WORD.lastIndex = 0;
    for (let m; (m = WORD.exec(line));) {
      const v = +m[2];
      switch (m[1]) {
        case "X": case "x": nx = absolute ? v : x + v; hasXY = true; break;
        case "Y": case "y": ny = absolute ? v : y + v; hasXY = true; break;
        case "E": case "e": ne = v; break;
        case "I": case "i": i = v; break;
        case "J": case "j": j = v; break;
      }
    }
    let pushed = 0;
    if (ne !== null) { pushed = absoluteE ? ne - e : ne; e = absoluteE ? ne : e + ne; }
    const prints = started && pushed > 0 && kind !== KIND.skip && (hasXY || code > 1);
    if (prints && code <= 1) add(x, y, nx, ny);
    else if (prints && i !== null && j !== null) {
      // An arc: around the centre (x + i, y + j), clockwise for G2. Drawn as short straight pieces.
      const cx = x + i, cy = y + j, r = Math.hypot(i, j), a0 = Math.atan2(y - cy, x - cx);
      let sweep = Math.atan2(ny - cy, nx - cx) - a0;
      if (code === 2) { if (sweep >= -1e-9) sweep -= 2 * Math.PI; } else if (sweep <= 1e-9) sweep += 2 * Math.PI;
      const steps = Math.max(1, Math.min(180, Math.ceil(Math.abs(sweep) / Math.max(0.12, Math.acos(Math.max(-1, 1 - 0.02 / Math.max(r, 0.02))) * 2))));
      let px = x, py = y;
      for (let s = 1; s <= steps; s++) {
        const a = a0 + sweep * s / steps, qx = s === steps ? nx : cx + r * Math.cos(a), qy = s === steps ? ny : cy + r * Math.sin(a);
        add(px, py, qx, qy); px = qx; py = qy;
      }
    }
    x = nx; y = ny;
  };

  const feed = (text) => {
    let at = 0;
    const n = text.length;
    while (at < n) {
      let end = text.indexOf("\n", at); if (end < 0) end = n;
      let c = text.charCodeAt(at);
      while ((c === 32 || c === 9) && at < end) c = text.charCodeAt(++at);
      if (c === 59) note(text.slice(at, end));                                                  // ;
      else if (c === 71 || c === 103) {                                                         // G
        const d = text.charCodeAt(at + 1) - 48, after = text.charCodeAt(at + 2);
        const single = !(after >= 48 && after <= 57);
        if (single && d >= 0 && d <= 3) {
          const line = text.slice(at + 2, end), stop = line.indexOf(";");
          move(d, stop < 0 ? line : line.slice(0, stop));
        } else if (!single && d === 9) {
          const code = (after - 48) + 90;
          if (code === 90) { absolute = true; absoluteE = true; } else if (code === 91) { absolute = false; absoluteE = false; }
          else if (code === 92) { const m = /E\s*(-?\d*\.?\d+)/i.exec(text.slice(at, end)); if (m) e = +m[1]; else if (!/[XYZ]/i.test(text.slice(at + 3, end))) e = 0; }
        }
      } else if (c === 77 || c === 109) {                                                       // M82 / M83: how E is counted
        if (text.charCodeAt(at + 1) === 56 && !(text.charCodeAt(at + 3) >= 48 && text.charCodeAt(at + 3) <= 57)) {
          const d = text.charCodeAt(at + 2);
          if (d === 50) absoluteE = true; else if (d === 51) absoluteE = false;
        }
      } else if (c === 84 || c === 116) {                                                       // T<n>, or T<n> H<hotend> on two-nozzle printers. Bambu also uses T255, T1000 and the like as commands
        const m = /^[Tt](\d+)(?:\s|;|$)/.exec(text.slice(at, end));
        if (m && +m[1] < 32) tool = +m[1];
      }
      at = end + 1;
    }
  };

  const finish = () => {
    // Drop layers nothing was printed on (the last marker before the end routine, for one).
    const kept = layers.filter((layer, n) => (n + 1 < layers.length ? layers[n + 1].first : count) > layer.first);
    return { buffer: buffer.slice(0, count * RECORD), count, layers: kept, tools: [...used].sort((a, b) => a - b), box: count ? box : [0, 0, 0, 0] };
  };
  return { feed, finish };
}

/** Parses a whole file's bytes, a few megabytes of text at a time. */
export function parse(data) {
  const p = parser(), text = new TextDecoder(), STEP = 4 << 20;
  let at = 0;
  while (at < data.length) {
    let end = Math.min(data.length, at + STEP);
    if (end < data.length) { const nl = data.indexOf(10, end); end = nl < 0 ? data.length : nl + 1; }
    p.feed(text.decode(data.subarray(at, end)));
    at = end;
  }
  return p.finish();
}

/** How many records of each kind there are, so the page lists only what the plate has. */
export function kindCounts(buffer, count) {
  const bytes = new Uint8Array(buffer), out = new Array(KINDS.length).fill(0);
  for (let i = 0; i < count; i++) out[bytes[i * RECORD + 23]]++;
  return out;
}
