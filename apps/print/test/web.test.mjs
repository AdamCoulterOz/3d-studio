import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { createPrintWeb, printerState, readLive } from "../dist/web.js";

const X2D = { name: "X2D", serial: "SERIAL1", model: "X2D" };
const reading = (over = {}) => ({ state: "IDLE", job_name: null, percent: null, minutes_left: null, layer: null, layers: null, nozzle_c: 25, bed_c: 24, trays: [], ...over });
const job = (id, over = {}) => ({ id, name: `${id}.3mf`, workspace: "stand-abcd", path: null, quantity: 2, completed: 0, state: "queued", detail: null, minutes: 42, ...over });

async function serve(t, over = {}, options = {}) {
  const calls = [];
  const ports = {
    printers: () => [X2D],
    live: async () => reading(),
    snapshot: () => ({ revision: "rev-1", paused: false, steps: ["Clear the bed"] }),
    jobs: () => [],
    confirm: async (serial, revision) => { calls.push(["confirm", serial, revision]); return { started: true, name: "a.3mf" }; },
    control: async (serial, action, revision) => { calls.push([action, serial, revision]); return {}; },
    ...over,
  };
  const handler = createPrintWeb(ports, options);
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async path => { const r = await fetch(base + path); return { status: r.status, body: await r.json() }; };
  const post = async (path, body, headers = { "x-studio": "1" }) => {
    const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { get, post, calls, base };
}

test("printer states are put in the page's words", () => {
  assert.equal(printerState(null), "offline");
  assert.equal(printerState("RUNNING"), "printing");
  assert.equal(printerState("PAUSE"), "paused");
  assert.equal(printerState("FINISH"), "finished");
  assert.equal(printerState("SOMETHING_NEW"), "ready");
});

test("a raw report is trimmed to what the page shows", () => {
  const out = readLive("RUNNING", { subtask_name: " stand ", mc_percent: "37", mc_remaining_time: 12, layer_num: 3, total_layer_num: 0, nozzle_temper: 219.6, bed_temper: "x" },
    [{ loaded: true, tray_color: "FF8800FF", tray_type: "PLA", label: "Orange" }, { loaded: false, tray_color: "000000FF" }]);
  assert.deepEqual(out, { state: "RUNNING", job_name: "stand", percent: 37, minutes_left: 12, layer: 3, layers: null, nozzle_c: 219.6, bed_c: null,
    trays: [{ color: "#ff8800", material: "PLA", name: "Orange" }] });
});

test("printers show the queue's job and workspace while it prints", async t => {
  const { get } = await serve(t, {
    live: async () => reading({ state: "RUNNING", job_name: "plate_1", percent: 40, minutes_left: 30 }),
    jobs: () => [job("a", { state: "printing" })],
  });
  const { status, body } = await get("/api/printers");
  assert.equal(status, 200);
  assert.equal(body.printers[0].state, "printing");
  assert.deepEqual(body.printers[0].job, { name: "a.3mf", workspace: "stand-abcd", path: null, percent: 40, minutes_left: 30, layer: null, layers: null });
  assert.equal(body.printers[0].camera, false);
});

test("a printer that cannot be read shows as offline, not as an error", async t => {
  const { get } = await serve(t, { live: async () => { throw new Error("no answer"); } });
  const { body } = await get("/api/printers");
  assert.equal(body.printers[0].state, "offline");
  assert.equal(body.printers[0].job, null);
});

test("only the front job can be acted on, and it carries the queue's view", async t => {
  const { get } = await serve(t, { jobs: () => [job("a", { state: "awaiting_setup", detail: "Waiting for you" }), job("b", { workspace: "other" })] });
  const { body } = await get("/api/queue");
  assert.equal(body.items.length, 2);
  assert.deepEqual(body.items[0].can, ["confirm", "pause"]);
  assert.equal(body.items[0].state, "needs_setup");
  assert.deepEqual(body.items[0].needs, ["Clear the bed"]);
  assert.equal(body.items[0].revision, "rev-1");
  assert.equal(body.items[0].printer_id, "SERIAL1");
  assert.deepEqual(body.items[1].can, []);
  assert.equal(body.items[1].revision, null);
  const one = await get("/api/queue?workspace=other");
  assert.deepEqual(one.body.items.map(item => item.id), ["b"]);
});

test("a paused queue offers resume, not confirm", async t => {
  const { get } = await serve(t, { snapshot: () => ({ revision: "rev-2", paused: true, steps: [] }), jobs: () => [job("a", { state: "awaiting_setup" })] });
  const { body } = await get("/api/queue");
  assert.equal(body.items[0].state, "held");
  assert.deepEqual(body.items[0].can, ["resume"]);
});

test("confirm, pause and resume pass on the view the page showed", async t => {
  const { post, calls } = await serve(t);
  const done = await post("/api/printers/SERIAL1/queue/confirm", { revision: "rev-1" });
  assert.equal(done.status, 200);
  assert.equal(done.body.started, true);
  await post("/api/printers/SERIAL1/queue/pause", { revision: "rev-1" });
  await post("/api/printers/SERIAL1/queue/resume", { revision: "rev-9" });
  assert.deepEqual(calls, [["confirm", "SERIAL1", "rev-1"], ["pause", "SERIAL1", "rev-1"], ["resume", "SERIAL1", "rev-9"]]);
});

test("a press is refused without the page's header, from another site, or without a view", async t => {
  const { post, calls } = await serve(t);
  assert.equal((await post("/api/printers/SERIAL1/queue/confirm", { revision: "rev-1" }, {})).status, 403);
  assert.equal((await post("/api/printers/SERIAL1/queue/confirm", { revision: "rev-1" }, { "x-studio": "1", origin: "https://elsewhere.example" })).status, 403);
  assert.equal((await post("/api/printers/SERIAL1/queue/confirm", {})).status, 400);
  assert.equal((await post("/api/printers/NOPE/queue/confirm", { revision: "rev-1" })).status, 404);
  assert.deepEqual(calls, []);
});

test("the queue's refusal reaches the page in its own words", async t => {
  const { post } = await serve(t, { confirm: async () => { throw new Error("The queue changed. Refresh and check again."); } });
  const out = await post("/api/printers/SERIAL1/queue/confirm", { revision: "old" });
  assert.equal(out.status, 409);
  assert.equal(out.body.message, "The queue changed. Refresh and check again.");
});

test("a confirm that does not start says why", async t => {
  const { post } = await serve(t, { confirm: async () => ({ started: false, reason: "the bed is not clear", steps: ["Clear the bed"] }) });
  const out = await post("/api/printers/SERIAL1/queue/confirm", { revision: "rev-1" });
  assert.deepEqual(out.body, { ok: true, started: false, message: "Not started: the bed is not clear", steps: ["Clear the bed"] });
});

test("behind lab-app nothing answers without a signed-in person", async t => {
  const { base } = await serve(t, {}, { requireUser: true });
  assert.equal((await fetch(`${base}/api/printers`)).status, 401);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/api/printers`, { headers: { "x-auth-user": "adam" } })).status, 200);
});

test("the camera gives a picture only when the printer has one", async t => {
  const { base } = await serve(t, { camera: async () => Buffer.from([0xff, 0xd8, 0xff]) });
  const picture = await fetch(`${base}/api/printers/SERIAL1/camera.jpg`);
  assert.equal(picture.headers.get("content-type"), "image/jpeg");
  assert.equal((await picture.arrayBuffer()).byteLength, 3);
  const none = await serve(t);
  assert.equal((await fetch(`${none.base}/api/printers/SERIAL1/camera.jpg`)).status, 404);
});

test("a slow camera read is shared, never started twice", async t => {
  let reads = 0, finish;
  const { base } = await serve(t, { camera: () => { reads += 1; return new Promise(resolve => { finish = resolve; }); } });
  const first = fetch(`${base}/api/printers/SERIAL1/camera.jpg`);
  const second = fetch(`${base}/api/printers/SERIAL1/camera.jpg`);
  while (!finish) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 30));
  finish(Buffer.from([0xff, 0xd8, 0xff]));
  assert.deepEqual([(await first).status, (await second).status], [200, 200]);
  assert.equal(reads, 1);
});

test("a job is tied to a 3D Studio workspace only by a well-formed studio_workspace", async () => {
  const { studioWorkspace } = await import("../dist/queue/tools.js");
  assert.equal(studioWorkspace("headphone-stand-7k2p"), "headphone-stand-7k2p");
  assert.equal(studioWorkspace("../etc"), null);
  assert.equal(studioWorkspace(undefined), null);
  const { studioPath } = await import("../dist/queue/tools.js");
  assert.equal(studioPath("slice/Plate 1.gcode.3mf"), "slice/Plate 1.gcode.3mf");
  for (const bad of ["/etc/passwd", "slice/../x", "slice//x", "a\\b", "", 7]) assert.equal(studioPath(bad), null);
});
