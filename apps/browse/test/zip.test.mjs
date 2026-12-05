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
