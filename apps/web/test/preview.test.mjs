// The slice preview's readers: files out of a .3mf (a zip), and printed lines out of G-code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { entries, read, readText } from "../public/lib/zip.js";
import { parse, kindOf, kindCounts, KINDS, RECORD } from "../public/lib/gcode.js";
import { camera } from "../public/lib/toolpath.js";

/** A small zip: each file stored or deflated. */
function zip(files) {
  const parts = [], directory = [];
  let at = 0;
  for (const [name, text, deflate] of files) {
    const raw = Buffer.from(text), body = deflate ? deflateRawSync(raw) : raw, n = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(deflate ? 8 : 0, 8); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(deflate ? 8 : 0, 10); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(at, 42);
    parts.push(local, n, body); directory.push(central, n); at += 30 + n.length + body.length;
  }
  const dir = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  const all = Buffer.concat([...parts, dir, end]);
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength);
}

test("reads stored and deflated files out of a zip", async () => {
  const buffer = zip([["Metadata/plate_1.gcode", "G1 X1 Y1 E1\n".repeat(200), true], ["Metadata/slice_info.config", "<config/>", false]]);
  const list = entries(buffer);
  assert.deepEqual([...list.keys()], ["Metadata/plate_1.gcode", "Metadata/slice_info.config"]);
  assert.equal(await readText(buffer, list.get("Metadata/slice_info.config")), "<config/>");
  assert.equal((await read(buffer, list.get("Metadata/plate_1.gcode"))).length, 2400);
  assert.throws(() => entries(new ArrayBuffer(64)), /not a zip/);
});

const lines = (r) => Array.from({ length: r.count }, (_, i) => {
  const f = new Float32Array(r.buffer, i * RECORD, 5), b = new Uint8Array(r.buffer, i * RECORD + 20, 4);
  return { from: [f[0], f[1]], to: [f[2], f[3]], z: +f[4].toFixed(3), width: b[0] / 100, height: b[1] / 200, tool: b[2], kind: KINDS[b[3]] };
});
const bytes = (text) => new TextEncoder().encode(text);

test("G-code becomes printed lines by layer, filament and kind (Bambu Studio's comments)", () => {
  const r = parse(bytes(`M83
; FEATURE: Custom
G1 X0 Y0
G1 X50 Y0 E5 ; the purge line: not part of the print
; CHANGE_LAYER
; Z_HEIGHT: 0.2
; LAYER_HEIGHT: 0.2
G1 X10 Y10 F30000
; FEATURE: Outer wall
; LINE_WIDTH: 0.42
G1 X20 Y10 E.4
; WIPE_START
G1 X18 Y10 E-.7
; WIPE_END
G1 Z0.6
G1 X20 Y10
G1 E.8 F1800
M620 S2A
T2
T255
M621 S2A
; FEATURE: Prime tower
G1 X20 Y20 E.4
; CHANGE_LAYER
; Z_HEIGHT: 0.4
; FEATURE: Support interface
G1 X30 Y20 E.4
; CHANGE_LAYER
; Z_HEIGHT: 0.6
G1 X0 Y0
`));
  assert.deepEqual(lines(r), [
    { from: [10, 10], to: [20, 10], z: 0.2, width: 0.42, height: 0.2, tool: 0, kind: "Outer wall" },
    { from: [20, 10], to: [20, 20], z: 0.2, width: 0.42, height: 0.2, tool: 2, kind: "Prime tower" },
    { from: [20, 20], to: [30, 20], z: 0.4, width: 0.42, height: 0.2, tool: 2, kind: "Support interface" },
  ]);
  // The last marker has nothing printed after it, so it is not a layer.
  assert.deepEqual(r.layers, [{ z: 0.2, first: 0 }, { z: 0.4, first: 2 }]);
  assert.deepEqual(r.tools, [0, 2]);
  assert.deepEqual(r.box, [10, 10, 30, 20]);
  assert.equal(kindCounts(r.buffer, r.count)[KINDS.indexOf("Prime tower")], 1);
});

test("a two-nozzle printer's filament change names the hotend too", () => {
  const r = parse(bytes(`M83
; CHANGE_LAYER
; Z_HEIGHT: 0.2
; FEATURE: Outer wall
T1 H0
G1 X10 Y0 E.4
T3 H1 ; the other nozzle
G1 X20 Y0 E.4
T1000 H1
SYNC T25
G1 X30 Y0 E.4
`));
  assert.deepEqual(lines(r).map((l) => l.tool), [1, 3, 3]);
  assert.deepEqual(r.tools, [1, 3]);
});

test("OrcaSlicer's comments, absolute extrusion and arcs", () => {
  const r = parse(bytes(`G90
M82
G92 E0
;LAYER_CHANGE
;Z:0.3
;HEIGHT:0.3
;TYPE:Sparse infill
;WIDTH:0.5
G1 X10 Y0
G1 X20 Y0 E1
G1 X30 Y0 E1
G3 X30 Y10 I0 J5 E2
`));
  const got = lines(r);
  // The move with no more filament pushed (E stays at 1) prints nothing. The half circle is drawn in pieces.
  assert.deepEqual(got[0], { from: [10, 0], to: [20, 0], z: 0.3, width: 0.5, height: 0.3, tool: 0, kind: "Infill" });
  assert.ok(got.length > 6);
  assert.deepEqual(got.at(-1).to, [30, 10]);
  assert.ok(Math.max(...got.slice(1).map((l) => l.to[0])) > 34.9, "counter-clockwise from (30,0) to (30,10) bulges to x = 35");
});

test("line kinds", () => {
  for (const [name, kind] of [["Outer wall", "Outer wall"], ["Inner wall", "Inner wall"], ["Sparse infill", "Infill"], ["Internal solid infill", "Solid infill"], ["Top surface", "Top and bottom"],
    ["Overhang wall", "Bridge"], ["Support", "Support"], ["Support interface", "Support interface"], ["Prime tower", "Prime tower"], ["Brim", "Skirt and brim"], ["Something new", "Other"]]) assert.equal(KINDS[kindOf(name)], kind, name);
  assert.equal(kindOf("Custom"), -1);
});

test("the camera looks at its target", () => {
  const cam = camera({ target: [100, 50, 5], turn: 0.4, tilt: 1, distance: 300 }, 1.5), m = cam.matrix, t = [100, 50, 5, 1];
  const clip = [0, 1, 2, 3].map((row) => m[row] * t[0] + m[4 + row] * t[1] + m[8 + row] * t[2] + m[12 + row] * t[3]);
  assert.ok(Math.abs(clip[0]) < 1e-3 && Math.abs(clip[1]) < 1e-3 && clip[3] > 0, "the target is at the middle of the screen, in front");
  assert.ok(cam.eye[2] > 5);
});
