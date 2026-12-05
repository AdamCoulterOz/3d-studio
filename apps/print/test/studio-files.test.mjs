import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkspaceStore } from "@studio/workspace-store";
import { StudioFiles } from "../dist/studio-files.js";

const tempDir = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-files-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const sha = text => createHash("sha256").update(text).digest("hex");

async function setup(t) {
  const dir = tempDir(t);
  const root = path.join(dir, "workspaces"); fs.mkdirSync(root);
  const slicer = new WorkspaceStore(root, "slice");
  const ws = await slicer.create("Bracket");
  const added = await slicer.addFile(ws.id, "slice", "bracket-plate-1.gcode.3mf", [Buffer.from("plate one")], { maxBytes: 1024 });
  const files = new StudioFiles(new WorkspaceStore(root, "print"), path.join(dir, "copies"));
  return { dir, root, ws, added, files, slicer };
}

test("a workspace plate is copied into Print's storage and checked against the log", async t => {
  const { ws, added, files, dir } = await setup(t);
  const copy = await files.take(ws.id, added.path);
  assert.equal(copy.sha256, sha("plate one"));
  assert.equal(copy.filename, "bracket-plate-1.gcode.3mf");
  assert.ok(copy.file_path.startsWith(path.join(dir, "copies")));
  assert.equal(fs.readFileSync(copy.file_path, "utf8"), "plate one");
});

test("a file changed after it was logged, or never logged, is refused", async t => {
  const { root, ws, added, files } = await setup(t);
  fs.writeFileSync(path.join(root, ws.id, added.path), "plate two");
  await assert.rejects(files.take(ws.id, added.path), /does not match what workspace .* log recorded/);
  fs.writeFileSync(path.join(root, ws.id, "slice", "loose.gcode.3mf"), "loose");
  await assert.rejects(files.take(ws.id, "slice/loose.gcode.3mf"), /has no SHA-256 in workspace/);
});

test("bad IDs, bad paths and links are refused", async t => {
  const { root, ws, files, dir } = await setup(t);
  await assert.rejects(files.take("Not An ID", "slice/x.3mf"), /not a workspace ID/);
  await assert.rejects(files.take(ws.id, "../x"), /must start with/);
  await assert.rejects(files.take(ws.id, "slice/../../x"), /not an allowed path/);
  await assert.rejects(files.take("missing-abcd", "slice/x.3mf"), /no workspace/);
  const outside = path.join(dir, "outside.gcode.3mf"); fs.writeFileSync(outside, "secret");
  fs.symlinkSync(outside, path.join(root, ws.id, "slice", "link.gcode.3mf"));
  fs.appendFileSync(path.join(root, ws.id, "log.jsonl"), JSON.stringify({ time: "t", app: "slice", action: "add", path: "slice/link.gcode.3mf", size: 6, sha256: sha("secret") }) + "\n");
  await assert.rejects(files.take(ws.id, "slice/link.gcode.3mf"), /link/);
});

test("queue_add takes a plate straight from a 3D Studio workspace", async t => {
  const { QueueDispatcher } = await import("../dist/queue/dispatcher.js");
  const { QueueStore } = await import("../dist/queue/store.js");
  const { QueueTools } = await import("../dist/queue/tools.js");
  const { ws, added, files } = await setup(t);
  const store = new QueueStore(tempDir(t));
  const printer = { name: "A1", serial: "039TEST", model: "a1" };
  const dispatcher = new QueueDispatcher(store, { printers: () => [printer], status: async () => ({ state: "IDLE", nozzles: null }), trays: async () => [],
    library: async () => null, print: async () => ({ ok: true }), now: () => Date.now() }, () => {});
  const inspected = [];
  const tools = new QueueTools(dispatcher, {
    inspect: async file => { inspected.push(file); return { sha256: sha(fs.readFileSync(file)), nozzle_diameters: [0.4], materials: ["PLA"], bed_type: "Textured PEI Plate", minutes: 10, grams: 5, filament_nozzles: null }; },
    filaments: async () => [{ position: 0, tray_info_idx: "GFA00", type: "PLA", color: "FFFFFF" }], filamentLabel: () => "PLA",
    studio: (workspace, studioPath) => files.take(workspace, studioPath),
  }, () => [printer]);
  const result = await tools.handle("queue_add", { jobs: [{ studio_workspace: ws.id, studio_path: added.path }] });
  assert.equal(result.added.length, 1);
  const job = store.read().printers[printer.serial].jobs[0];
  assert.equal(job.workspace, ws.id);
  assert.equal(job.workspace_path, added.path);
  assert.equal(job.file.sha256, sha("plate one"));
  assert.ok(!inspected[0].includes(path.join("workspaces", ws.id)), "Print inspects its own copy, never the workspace file");
  await assert.rejects(tools.handle("queue_add", { jobs: [{ studio_workspace: ws.id, studio_path: "slice/missing.gcode.3mf" }] }), /has no SHA-256|no file/);
});
