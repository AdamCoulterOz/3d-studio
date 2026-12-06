// The setup model: a printer's own report, read into one shape with one name per thing.
// The reports are real ones from the X2D and the A1 (6 December 2026), with identities replaced.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { reportedNozzles } from "bambu-printer-mcp/dist/safety/printer-state.js";
import { buildPlate, currentSetup, nozzleId, possibleSetup, sourceName, sourceTray, targetSetup, trayFeeds } from "../dist/setup/model.js";
import { SetupError, handlePrinterSetup, libraryReel, setupTools } from "../dist/setup/tools.js";

const fixture = name => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const nozzles = report => reportedNozzles(report).map(nozzle => ({ id: nozzle.index, diameter_mm: nozzle.diameter, material: nozzle.type, flow: nozzle.flow }));
const equipment = { hotends_mm: [0.4, 0.4, 0.4, 0.2, 0.6], installed_hotends_mm: [0.4, 0.4], plates: ["textured_plate", "engineering_plate"], installed_plate: "textured_plate", accessories: [] };
const orange = "AAAA0000000000000000000000000004";
const spools = [
  { id: "reel-orange", rfid: orange, filament_id: "GFA01", material: "PLA", brand: "Bambu", name: "PLA Matte", color: "#F99963", net_weight_g: 1000, quantities: { printer: { remaining_weight_g: 640 } } },
  { id: "reel-green", rfid: null, filament_id: "GFG02", material: "PETG", brand: "Bambu", name: "Bambu PETG HF", color: "00AE42FF", net_weight_g: 1000 },
];
const library = spools.map(libraryReel);
const x2d = () => currentSetup({ printer: { name: "X2D", model: "x2d" }, report: fixture("x2d-report"), nozzles: nozzles(fixture("x2d-report")),
  equipment, library, reelIds: new Map([[orange, "reel-orange"]]), observedAt: "2026-12-06T05:31:00.000Z" });
const source = (setup, name) => setup.sources.find(entry => entry.source === name);

test("the X2D's main nozzle is the left one, and each AMS feeds the nozzle the printer says it does", () => {
  const setup = x2d();
  assert.deepEqual(setup.nozzles, [
    { nozzle: "left", role: "main", drive: "direct", diameter_mm: 0.4, material: "hardened_steel", flow: "standard" },
    { nozzle: "right", role: "auxiliary", drive: "bowden", diameter_mm: 0.4, material: "hardened_steel", flow: "standard" },
  ]);
  assert.deepEqual(setup.sources.map(entry => [entry.source, entry.feeds.join(), entry.state]), [
    ["ams1.slot1", "left", "ready"], ["ams1.slot2", "left", "ready"], ["ams1.slot3", "left", "ready"], ["ams1.slot4", "left", "ready"],
    ["ams_ht1", "right", "busy"], ["external.left", "left", "unknown"], ["external.right", "right", "unknown"],
  ]);
  assert.equal(setup.build_plate, "textured_pei");
  assert.equal(setup.model, "x2d");
});

test("a loaded reel carries its library ID and what the account knows about it", () => {
  const setup = x2d();
  assert.deepEqual(source(setup, "ams1.slot4").reel, { reel_id: "reel-orange", material: "PLA", product: "Bambu PLA Matte", product_id: "GFA01", colour: "#F99963", remaining_g: 640 });
  // A reel the library does not know still shows what its tag says, with an estimate from the tray.
  assert.deepEqual(source(setup, "ams_ht1").reel, { reel_id: null, material: "ABS", product: "Bambu Lab ABS", product_id: "GFB00", colour: "#87909A", remaining_g: 150 });
  assert.equal(source(setup, "external.left").reel, null);
});

test("nothing in a setup says where a fact came from", () => {
  assert.doesNotMatch(JSON.stringify(x2d()), /evidence|rfid|tray|extruder|index/i);
});

test("sources and nozzles map back to the printer's own numbers", () => {
  assert.equal(nozzleId("x2d", "left"), 1);
  assert.equal(nozzleId("x2d", "right"), 0);
  assert.equal(nozzleId("h2d", "right"), 0);
  assert.equal(nozzleId("a1", "main"), 0);
  for (const [name, tray] of [["ams1.slot1", 0], ["ams1.slot4", 3], ["ams2.slot1", 4], ["ams_ht1", 128], ["external.left", 254], ["external.right", 255]]) {
    assert.equal(sourceTray("x2d", name), tray);
  }
  assert.equal(sourceName("x2d", 0, 3), "ams1.slot4");
  assert.equal(sourceName("x2d", 128, 0), "ams_ht1");
  assert.equal(sourceTray("a1", "external"), 254);
  assert.equal(sourceTray("a1", "external.left"), undefined);
  assert.equal(sourceTray("x2d", "bench"), undefined);
});

test("a one-nozzle printer has a main nozzle and one spool holder", () => {
  const report = fixture("a1-report");
  const setup = currentSetup({ printer: { name: "A1", model: "A1" }, report, nozzles: nozzles(report), observedAt: "2026-12-06T05:31:00.000Z" });
  assert.deepEqual(setup.nozzles, [{ nozzle: "main", role: "main", drive: "direct", diameter_mm: 0.4, material: "stainless_steel", flow: "standard" }]);
  assert.deepEqual(setup.sources, [{ source: "external", feeds: ["main"], state: "ready", reel: { reel_id: null, material: "PLA", product: "Bambu Lab PLA Matte", product_id: "GFA01", colour: "#FFFFFF", remaining_g: null } }]);
  assert.equal(setup.build_plate, "unknown");
});

test("an AMS that is drying, and an empty slot, say so", () => {
  const report = fixture("x2d-report");
  report.gcode_state = "IDLE";
  report.ams.ams[0].dry_time = 120;
  report.ams.ams[0].tray[1] = { id: "1" };
  report.ams.tray_exist_bits = "1000d";
  const setup = currentSetup({ printer: { name: "X2D", model: "x2d" }, report, nozzles: nozzles(report), observedAt: "now" });
  assert.equal(source(setup, "ams1.slot1").state, "drying");
  assert.equal(source(setup, "ams1.slot2").state, "empty");
  assert.equal(source(setup, "ams_ht1").state, "ready");
});

test("build plates have one name however they were spelt", () => {
  assert.equal(buildPlate("textured_plate"), "textured_pei");
  assert.equal(buildPlate("Textured PEI Plate"), "textured_pei");
  assert.equal(buildPlate("eng_plate"), "engineering");
  assert.equal(buildPlate("hot_plate"), "smooth_pei");
  assert.equal(buildPlate("High Temp Plate"), "smooth_pei");
  assert.equal(buildPlate("engineering"), "engineering");
  assert.equal(buildPlate(""), undefined);
});

test("the possible view lists what is owned and where each library reel is", () => {
  const possible = possibleSetup(x2d(), equipment, library);
  assert.deepEqual(possible.build_plates, ["textured_pei", "engineering"]);
  assert.deepEqual(possible.nozzles[0], { nozzle: "left", role: "main", drive: "direct", diameters_mm: [0.2, 0.4, 0.6] });
  assert.equal(possible.reels.find(reel => reel.reel_id === "reel-orange").loaded_in, "ams1.slot4");
  assert.equal(possible.reels.find(reel => reel.reel_id === "reel-green").loaded_in, null);
  assert.equal(possible.reels.find(reel => reel.reel_id === "reel-green").product, "Bambu PETG HF");
  // Loaded reels the library does not know are there to print with too.
  assert.ok(possible.reels.some(reel => reel.reel_id === null && reel.material === "ABS" && reel.loaded_in === "ams_ht1"));
});

test("a planned setup changes only what was asked", () => {
  const current = x2d();
  const planned = targetSetup(current, possibleSetup(current, equipment, library), equipment, {
    build_plate: "engineering", nozzles: [{ nozzle: "left", diameter_mm: 0.6 }], sources: [{ source: "external.right", reel_id: "reel-green" }] });
  assert.ok("setup" in planned);
  const { setup } = planned;
  assert.equal(setup.build_plate, "engineering");
  assert.deepEqual(setup.nozzles[0], { nozzle: "left", role: "main", drive: "direct", diameter_mm: 0.6, material: "unknown", flow: "unknown" });
  assert.deepEqual(setup.nozzles[1], current.nozzles[1]);
  assert.deepEqual(source(setup, "external.right"), { source: "external.right", feeds: ["right"], state: "ready",
    reel: { reel_id: "reel-green", material: "PETG", product: "Bambu PETG HF", product_id: "GFG02", colour: "#00AE42", remaining_g: null } });
  assert.deepEqual(source(setup, "ams1.slot1"), source(current, "ams1.slot1"));
  // The current setup is not touched.
  assert.equal(current.build_plate, "textured_pei");
});

test("a loaded reel keeps the printer's estimate of what is left in the possible view", () => {
  // The account has no remaining weight for this reel, so only the printer's tray estimate says what is left.
  const bare = spools.map(({ quantities, ...spool }) => spool).map(libraryReel);
  const report = fixture("x2d-report");
  const current = currentSetup({ printer: { name: "X2D", model: "x2d" }, report, nozzles: nozzles(report),
    equipment, library: bare, reelIds: new Map([[orange, "reel-orange"]]), observedAt: "now" });
  const loaded = source(current, "ams1.slot4").reel;
  assert.equal(typeof loaded.remaining_g, "number");
  const listed = possibleSetup(current, equipment, bare).reels.find(reel => reel.reel_id === "reel-orange");
  assert.deepEqual(listed, { ...loaded, loaded_in: "ams1.slot4" });
});

test("a reel planned onto another source leaves the one it is on", () => {
  const current = x2d();
  const planned = targetSetup(current, possibleSetup(current, equipment, library), equipment, { sources: [{ source: "external.left", reel_id: "reel-orange" }] });
  assert.equal(source(planned.setup, "external.left").reel.reel_id, "reel-orange");
  assert.deepEqual(source(planned.setup, "ams1.slot4"), { source: "ams1.slot4", feeds: ["left"], state: "empty", reel: null });
});

test("a planned setup the person cannot make is refused with the field, the value and what is accepted", () => {
  const current = x2d();
  const possible = possibleSetup(current, equipment, library);
  const refused = change => targetSetup(current, possible, equipment, change).reasons.map(reason => [reason.field, reason.value]);
  assert.deepEqual(refused({ build_plate: "supertack" }), [["build_plate", "supertack"]]);
  assert.deepEqual(refused({ nozzles: [{ nozzle: "left", diameter_mm: 0.8 }] }), [["nozzles.diameter_mm", 0.8]]);
  // One 0.6 mm hotend is owned, so both nozzles cannot be 0.6.
  assert.deepEqual(refused({ nozzles: [{ nozzle: "left", diameter_mm: 0.6 }, { nozzle: "right", diameter_mm: 0.6 }] }), [["nozzles.diameter_mm", 0.6]]);
  assert.deepEqual(refused({ nozzles: [{ nozzle: "main", diameter_mm: 0.4 }] }), [["nozzles.nozzle", "main"]]);
  assert.deepEqual(refused({ sources: [{ source: "ams3.slot1", reel_id: "reel-green" }] }), [["sources.source", "ams3.slot1"]]);
  assert.deepEqual(refused({ sources: [{ source: "external.left", reel_id: "reel-missing" }] }), [["sources.reel_id", "reel-missing"]]);
  assert.deepEqual(refused({ sources: [{ source: "external.left", reel_id: "reel-green" }, { source: "external.right", reel_id: "reel-green" }] }), [["sources.reel_id", "reel-green"]]);
  const [reason] = targetSetup(current, possible, equipment, { build_plate: "supertack" }).reasons;
  assert.deepEqual(reason.expected, ["textured_pei", "engineering"]);
});

test("a changed nozzle cannot take the hotend another nozzle is using", () => {
  const owned = { ...equipment, hotends_mm: [0.4, 0.6] };
  const report = fixture("x2d-report");
  report.device.nozzle.info[0].diameter = 0.6; // the right nozzle
  const current = currentSetup({ printer: { name: "X2D", model: "x2d" }, report, nozzles: nozzles(report), equipment: owned, observedAt: "now" });
  const planned = targetSetup(current, possibleSetup(current, owned, []), owned, { nozzles: [{ nozzle: "left", diameter_mm: 0.6 }] });
  assert.deepEqual(planned.reasons.map(reason => [reason.field, reason.value]), [["nozzles.diameter_mm", 0.6]]);
  // Swapping the two sizes over needs nothing more than is owned.
  assert.ok("setup" in targetSetup(current, possibleSetup(current, owned, []), owned, { nozzles: [{ nozzle: "left", diameter_mm: 0.6 }, { nozzle: "right", diameter_mm: 0.4 }] }));
});

test("a reel's weight when new is never given as what remains", () => {
  const report = fixture("x2d-report");
  const abs = "AAAA0000000000000000000000000005";
  const rows = [{ id: "reel-abs", rfid: abs, material: "ABS", brand: "Bambu", name: "ABS", color: "87909AFF", net_weight_g: 1000 }];
  const setup = currentSetup({ printer: { name: "X2D", model: "x2d" }, report, nozzles: nozzles(report), library: rows.map(libraryReel), reelIds: new Map([[abs, "reel-abs"]]), observedAt: "now" });
  // The printer says 15 % of 1000 g is left; the account has no figure of its own.
  assert.equal(source(setup, "ams_ht1").reel.remaining_g, 150);
});

test("printer_setup answers current, possible and a change from one reading", async () => {
  const report = fixture("x2d-report");
  const ports = {
    printer: () => ({ name: "X2D", serial: "S1", model: "x2d" }), report: async () => report, nozzles,
    equipment: () => equipment, library: async () => spools,
    reelIds: (rows, ids) => new Map(ids.flatMap(id => rows.some(row => row.rfid === id) ? [[id, rows.find(row => row.rfid === id).id]] : [])),
  };
  const now = () => new Date("2026-12-06T05:31:00Z");
  const current = await handlePrinterSetup({}, ports, now);
  assert.equal(current.setup.observed_at, "2026-12-06T05:31:00.000Z");
  assert.equal(source(current.setup, "ams1.slot4").reel.reel_id, "reel-orange");
  const possible = await handlePrinterSetup({ view: "possible" }, ports, now);
  assert.equal(possible.possible.reels.length, 6);
  const planned = await handlePrinterSetup({ change: { nozzles: [{ nozzle: "right", diameter_mm: 0.2, material: "stainless_steel" }] } }, ports, now);
  assert.equal(planned.possible_setup, true);
  assert.deepEqual(planned.setup.nozzles[1], { nozzle: "right", role: "auxiliary", drive: "bowden", diameter_mm: 0.2, material: "stainless_steel", flow: "unknown" });
  const refused = await handlePrinterSetup({ change: { build_plate: "cool" } }, ports, now);
  assert.equal(refused.possible_setup, false);
  assert.equal(refused.reasons[0].field, "build_plate");
  await assert.rejects(handlePrinterSetup({ view: "possible", change: {} }, ports, now), SetupError);
  await assert.rejects(handlePrinterSetup({ change: { build_plate: "glass" } }, ports, now), /build_plate must be one of/);
  await assert.rejects(handlePrinterSetup({}, { ...ports, report: async () => { throw new Error("offline"); } }, now), /could not be read/);
  // With the library unreadable, loaded reels are still listed and the reply says what is missing.
  const partial = await handlePrinterSetup({ view: "possible" }, { ...ports, library: async () => null }, now);
  assert.equal(partial.possible.reels.length, 5);
  assert.match(partial.note, /library could not be read/);
});

test("the tool's words name nothing of how the printer reports itself", () => {
  assert.doesNotMatch(JSON.stringify(setupTools), /tray|extruder|index|serial|rfid|deputy/i);
});

test("each AMS tray's nozzle is read from where the printer says the unit is plugged in", () => {
  const report = { ams: { ams: [{ id: "0", info: "11002103" }, { id: "128", info: "10002004" }, { id: "1" }] } };
  assert.deepEqual([...trayFeeds("x2d", report)], [[0, 1], [1, 1], [2, 1], [3, 1], [128, 0]]);
  // A one-nozzle printer has nothing to tell apart.
  assert.equal(trayFeeds("a1", report).size, 0);
  assert.equal(trayFeeds("x2d", {}).size, 0);
});
