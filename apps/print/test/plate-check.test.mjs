// One validator: plate_check reports what queue_add would refuse, with typed reasons.
import assert from "node:assert/strict";
import test from "node:test";
import { QueueTools } from "../dist/queue/tools.js";
import { feedReasons, plateDifferences, plateNozzles, plateReasons, printedNozzles } from "../dist/setup/validate.js";

const equipment = { hotends_mm: [0.4, 0.4, 0.2, 0.6], installed_hotends_mm: [0.4, 0.4], plates: ["textured_plate", "engineering_plate"], installed_plate: "textured_plate", accessories: [] };
const fitted = [{ index: 0, diameter: 0.4, type: "hardenedsteel", flow: "standard" }, { index: 1, diameter: 0.4, type: "hardenedsteel", flow: "standard" }];
const plate = extra => ({ nozzle_diameters: [0.4, 0.4], bed_type: "Textured PEI Plate", ...extra });

test("a plate's nozzles are named as a setup names them", () => {
  // The printer numbers the X2D's right nozzle 0 and its left nozzle 1.
  assert.deepEqual(plateNozzles("x2d", plate({ nozzle_diameters: [0.4, 0.6], nozzle_types: ["hardened_steel", "stainless_steel"], nozzle_flows: ["Standard", "High Flow"] })), [
    { nozzle: "right", diameter_mm: 0.4, material: "hardened_steel", flow: "standard" },
    { nozzle: "left", diameter_mm: 0.6, material: "stainless_steel", flow: "high_flow" },
  ]);
  assert.deepEqual(plateNozzles("x2d", plate({ nozzle_diameters: [0.4], used_nozzles: [1] })), [{ nozzle: "left", diameter_mm: 0.4 }]);
  assert.deepEqual(plateNozzles("a1", plate({ nozzle_diameters: [0.4] })), [{ nozzle: "main", diameter_mm: 0.4 }]);
});

test("each reason names the field, the file's value and the setup's value", () => {
  const reasons = plateReasons("X2D", "x2d", plate({ nozzle_diameters: [0.8, 0.4], bed_type: "High Temp Plate", nozzle_types: ["hardened_steel", "undefine"] }), { equipment, fitted });
  assert.deepEqual(reasons.map(({ field, file, setup }) => ({ field, file, setup })), [
    { field: "nozzles.diameter_mm", file: 0.8, setup: [0.4, 0.4, 0.2, 0.6] },
    { field: "build_plate", file: "smooth_pei", setup: ["textured_pei", "engineering"] },
    { field: "nozzles.material", file: "undefine", setup: "hardened_steel" },
  ]);
  assert.deepEqual(plateReasons("X2D", "x2d", plate({ nozzle_types: ["hardened_steel", "hardened_steel"], nozzle_flows: ["Standard", "Standard"] }), { equipment, fitted }), []);
});

test("only the nozzles a plate prints with are checked for size and ownership", () => {
  // Sliced with 0.6 on both nozzles but printing only from the left (1); one 0.6 hotend is owned.
  const inspection = { nozzleDiameters: [0.6, 0.6], nozzleTypes: ["hardened_steel", "hardened_steel"], nozzleFlows: ["standard", "standard"], printedNozzleIndices: [1] };
  const leftOnly = { ...plate(), ...printedNozzles(inspection) };
  assert.deepEqual(leftOnly.nozzle_diameters, [0.6]); assert.deepEqual(leftOnly.used_nozzles, [1]);
  assert.deepEqual(plateReasons("X2D", "x2d", leftOnly, { equipment, fitted }), []);
  assert.deepEqual(plateNozzles("x2d", leftOnly), [{ nozzle: "left", diameter_mm: 0.6, material: "hardened_steel", flow: "standard" }]);
  assert.deepEqual(plateDifferences("x2d", leftOnly, { fitted }), [{ field: "nozzles.diameter_mm", nozzle: "left", current: 0.4, needed: 0.6 }]);
  // Both nozzles printed: both need their own 0.6 hotend.
  const both = { ...plate(), ...printedNozzles({ ...inspection, printedNozzleIndices: [0, 1] }) };
  assert.equal(plateReasons("X2D", "x2d", both, { equipment, fitted })[0].field, "nozzles.diameter_mm");
  // Left 0.6 TPU, right 0.4 support: the 0.6 owned and the 0.4s are enough.
  const mixed = { ...plate(), ...printedNozzles({ nozzleDiameters: [0.4, 0.6], printedNozzleIndices: [0, 1] }) };
  assert.deepEqual(plateReasons("X2D", "x2d", mixed, { equipment, fitted }), []);
  // No list, or a malformed one: every nozzle counts.
  for (const printedNozzleIndices of [undefined, [2], [1, 1]]) assert.deepEqual(printedNozzles({ ...inspection, printedNozzleIndices }).nozzle_diameters, [0.6, 0.6]);
});

test("a filament bound to a nozzle nothing feeds is refused", () => {
  const sources = [{ source: "ams1.slot1", feeds: ["left"] }, { source: "external.left", feeds: ["left"] }];
  const [reason] = feedReasons("X2D", "x2d", plate({ filament_nozzles: [1, 0] }), sources);
  assert.deepEqual({ field: reason.field, file: reason.file, setup: reason.setup }, { field: "sources.feeds", file: "right", setup: ["left"] });
  assert.deepEqual(feedReasons("X2D", "x2d", plate({ filament_nozzles: [1, 1] }), sources), []);
});

test("a difference from the printer now is a step for the person, not a refusal", () => {
  assert.deepEqual(plateDifferences("x2d", plate({ nozzle_diameters: [0.4, 0.6], bed_type: "Engineering Plate" }), { fitted, build_plate: "textured_pei" }), [
    { field: "nozzles.diameter_mm", nozzle: "left", current: 0.4, needed: 0.6 },
    { field: "build_plate", current: "textured_pei", needed: "engineering" },
  ]);
});

test("plate_check and queue_add give the same answer", async () => {
  let inspection = { sha256: "a".repeat(64), nozzle_diameters: [0.4, 0.4], materials: ["PLA"], bed_type: "High Temp Plate", minutes: 30, grams: 12, filament_nozzles: [1], nozzle_types: ["undefine", "undefine"], nozzle_flows: null, used_nozzles: null };
  const dispatcher = { printer: () => ({ name: "X2D", serial: "S1", model: "x2d" }), store: { read: () => ({ equipment: { S1: equipment }, printers: {}, maintenance: {} }) } };
  const tools = new QueueTools(dispatcher, {
    inspect: async () => inspection, filaments: async () => [{ position: 0, tray_info_idx: "GFA01", type: "PLA", color: "F99963" }], filamentLabel: () => "Orange PLA Matte",
    fitted: async () => fitted, studio: async (workspace, at) => ({ file_path: `/copies/${workspace}/${at}`, sha256: "a".repeat(64), filename: "part-plate-1.gcode.3mf" }),
  }, () => []);
  const args = { studio_workspace: "bracket-7k2p", studio_path: "slice/part-plate-1.gcode.3mf" };
  const refused = await tools.handle("plate_check", args);
  assert.equal(refused.accepted, false);
  assert.deepEqual(refused.reasons.map(reason => reason.field), ["build_plate", "nozzles.material", "nozzles.material"]);
  assert.equal(refused.reasons[0].file, "smooth_pei");
  await assert.rejects(tools.handle("queue_add", { jobs: [args] }), error => error.message.includes(refused.reasons[0].message));

  inspection = { ...inspection, bed_type: "Engineering Plate", nozzle_types: ["hardened_steel", "hardened_steel"] };
  const accepted = await tools.handle("plate_check", { ...args, plate: 1 });
  assert.equal(accepted.accepted, true);
  assert.deepEqual(accepted.sliced_for, {
    build_plate: "engineering",
    nozzles: [{ nozzle: "left", diameter_mm: 0.4, material: "hardened_steel" }, { nozzle: "right", diameter_mm: 0.4, material: "hardened_steel" }],
    filaments: [{ filament: 1, material: "PLA", colour: "#F99963", name: "Orange PLA Matte", nozzle: "left" }],
    estimate: { minutes: 30, grams: 12 },
  });
  assert.deepEqual(accepted.differs_from_now, [{ field: "build_plate", current: "textured_pei", needed: "engineering" }]);
  assert.doesNotMatch(JSON.stringify(accepted), /copies|file_path|index/);
});

test("a file the inspection refuses is a reason, not a thrown error", async () => {
  const tools = new QueueTools(undefined, {
    inspect: async () => { throw new Error("The file was sliced for another printer model."); }, filaments: async () => [], filamentLabel: () => "",
    studio: async () => ({ file_path: "/copies/x", sha256: "", filename: "part.gcode.3mf" }),
  }, () => [{ name: "A1", serial: "S2", model: "a1" }]);
  const result = await tools.handle("plate_check", { studio_workspace: "bracket-7k2p", studio_path: "slice/part.gcode.3mf" });
  assert.equal(result.accepted, false);
  assert.deepEqual(result.reasons, [{ field: "file", file: null, setup: null, message: "The file was sliced for another printer model." }]);
  assert.equal(result.sliced_for, undefined);
});

test("with no printer named, the plate goes to the one printer of the model it was sliced for", async () => {
  const printers = [{ name: "A1", serial: "S2", model: "a1" }, { name: "X2D", serial: "S1", model: "x2d" }];
  const sliced = { sha256: "a".repeat(64), nozzle_diameters: [0.4, 0.4], materials: ["PLA"], bed_type: "Textured PEI Plate", minutes: 30, grams: 12, filament_nozzles: [1], nozzle_types: null, nozzle_flows: null, used_nozzles: null };
  const make = fits => new QueueTools(undefined, {
    inspect: async (_file, model) => { if (!fits.includes(model)) throw new Error("The file was sliced for another printer model."); return sliced; },
    filaments: async () => [{ position: 0, tray_info_idx: "GFA01", type: "PLA", color: "F99963" }], filamentLabel: () => "Orange PLA Matte",
    studio: async () => ({ file_path: "/copies/x", sha256: "a".repeat(64), filename: "part.gcode.3mf" }),
  }, () => printers);
  const args = { studio_workspace: "bracket-7k2p", studio_path: "slice/part.gcode.3mf" };
  assert.equal((await make(["x2d"]).handle("plate_check", args)).printer, "X2D");
  // Two printers of the model, or none: the caller has to say.
  await assert.rejects(make(["x2d", "a1"]).handle("plate_check", args), /Say which printer: A1, X2D/);
  await assert.rejects(make([]).handle("plate_check", args), /Say which printer/);
  assert.equal((await make([]).handle("plate_check", { ...args, printer: "A1" })).accepted, false);
});
