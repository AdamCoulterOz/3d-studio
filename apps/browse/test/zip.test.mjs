import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { zipEntries, zipExtract } from "../dist/zip.js";

// A minimal zip writer (no CRCs: the reader doesn't check them).
function makeZip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, text, deflate] of files) {
    const raw = Buffer.from(text), data = deflate ? deflateRawSync(raw) : raw, n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data); centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

test("takes one file out of a zip, by full path or by its file name", () => {
  const zip = makeZip([["models/", "", false], ["models/Tray.3mf", "tray bytes ".repeat(50), true], ["readme.txt", "hi", false]]);
  assert.deepEqual(zipEntries(zip).map((e) => e.name), ["models/", "models/Tray.3mf", "readme.txt"]);
  assert.equal(zipExtract(zip, "models/Tray.3mf").toString(), "tray bytes ".repeat(50));
  assert.equal(zipExtract(zip, "Tray.3mf").toString(), "tray bytes ".repeat(50));
  assert.equal(zipExtract(zip, "readme.txt").toString(), "hi");
  assert.throws(() => zipExtract(zip, "missing.stl"), /not in the downloaded zip/);
  assert.throws(() => zipEntries(Buffer.from("not a zip at all, honestly")), /Not a zip/);
});

test("refuses a file that unpacks past the limit, even when the zip under-states its size", () => {
  const big = "x".repeat(100000);
  const zip = makeZip([["big.stl", big, true]]);
  assert.equal(zipExtract(zip, "big.stl", 100000).length, 100000);
  assert.throws(() => zipExtract(zip, "big.stl", 1000), /more than the 1000-byte limit/);
  // Say the entry is 10 bytes: unpacking stops there instead of filling memory.
  const lying = Buffer.from(zip);
  const dir = lying.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  lying.writeUInt32LE(10, dir + 24);
  assert.throws(() => zipExtract(lying, "big.stl", 1000), /wrong size/);
});

test("finds a file the site renamed when zipping it", () => {
  const zip = makeZip([["Grifintiy_Finnish_kit_Tray.3mf", "tray", false], ["notes.txt", "n", false]]);
  assert.equal(zipExtract(zip, "Grifintiy Finnish kit Tray.3mf").toString(), "tray");
  // A different file of the same type never stands in for a missing one (it may be protected).
  const other = makeZip([["bracket.stl", "bracket", false]]);
  assert.throws(() => zipExtract(other, "base.stl"), /not in the downloaded zip \(it holds bracket\.stl\)/);
  const two = makeZip([["a.3mf", "a", false], ["b.3mf", "b", false]]);
  assert.throws(() => zipExtract(two, "c.3mf"), /it holds a\.3mf, b\.3mf/);
  assert.throws(() => zipExtract(makeZip([]), "c.3mf"), /zip is empty/);
  // Non-Latin names keep their letters, and an ambiguous loose match is refused.
  const cjk = makeZip([["支架_.3mf", "bracket", false], ["底座_.3mf", "base", false]]);
  assert.equal(zipExtract(cjk, "底座 .3mf").toString(), "base");
  const twins = makeZip([["a/Part 1.stl", "one", false], ["b/part_1.stl", "two", false], ["c.stl", "c", false]]);
  assert.throws(() => zipExtract(twins, "PART-1.stl"), /not in the downloaded zip/);
});
