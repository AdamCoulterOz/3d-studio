// Reads one file out of a zip held in memory. MakerWorld only hands out its raw model
// files as one zip, so a single file is downloaded as the zip and taken out here.

import { inflateRawSync } from "node:zlib";

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
}

/** The entries in a zip's central directory. Zip64 archives are refused. */
export function zipEntries(zip: Buffer): ZipEntry[] {
  // The end-of-central-directory record sits in the last 22 + 65535 bytes.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a zip file.");
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error("This zip is too large to read (zip64).");
  const out: ZipEntry[] = [];
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) throw new Error("The zip's file list is damaged.");
    const nameLen = zip.readUInt16LE(p + 28), extraLen = zip.readUInt16LE(p + 30), commentLen = zip.readUInt16LE(p + 32);
    out.push({
      method: zip.readUInt16LE(p + 10),
      compressedSize: zip.readUInt32LE(p + 20),
      size: zip.readUInt32LE(p + 24),
      offset: zip.readUInt32LE(p + 42),
      name: zip.toString("utf8", p + 46, p + 46 + nameLen),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** The file called `name` (matched on its full path, else on the last part of it), refused when it unpacks past maxBytes. */
export function zipExtract(zip: Buffer, name: string, maxBytes = Infinity): Buffer {
  const files = zipEntries(zip).filter((e) => !e.name.endsWith("/"));
  const base = (s: string) => s.split("/").pop()!;
  // Sites rename files when they zip them (spaces to underscores, other case), so fall back to
  // a loose match on letters and digits, and then to the only file with the same extension.
  const loose = (s: string) => base(s).toLowerCase().replace(/[^\p{L}\p{N}.]+/gu, "");
  // A fallback is taken only when exactly one file fits, never a guess between several.
  const only = (list: ZipEntry[]) => (list.length === 1 ? list[0] : undefined);
  const ext = (s: string) => /\.[^./]+$/.exec(s)?.[0].toLowerCase();
  const sameExt = files.filter((e) => ext(e.name) === ext(name));
  const hit =
    files.find((e) => e.name === name) ??
    only(files.filter((e) => base(e.name) === base(name))) ??
    only(files.filter((e) => loose(e.name) === loose(name))) ??
    only(sameExt);
  if (!hit) {
    const listed = files.slice(0, 10).map((e) => e.name).join(", ");
    if (!files.length) throw new Error(`The downloaded zip is empty, so ${name} isn't available on its own. The designer may only share it inside print profiles.`);
    throw new Error(`${name} is not in the downloaded zip (it holds ${listed}${files.length > 10 ? ", …" : ""}).`);
  }
  const tooBig = () => new Error(`${name} unpacks to more than the ${maxBytes}-byte limit.`);
  if (hit.size > maxBytes) throw tooBig();
  if (zip.readUInt32LE(hit.offset) !== 0x04034b50) throw new Error("The zip is damaged.");
  const start = hit.offset + 30 + zip.readUInt16LE(hit.offset + 26) + zip.readUInt16LE(hit.offset + 28);
  const data = zip.subarray(start, start + hit.compressedSize);
  if (hit.method === 0) return Buffer.from(data);
  if (hit.method === 8) {
    let out: Buffer;
    try {
      // Stop at the declared size (or the limit), so a lying header can't make it unpack gigabytes.
      out = inflateRawSync(data, { maxOutputLength: Math.max(1, Math.min(hit.size, maxBytes)) });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw hit.size <= maxBytes ? new Error(`${name} came out the wrong size.`) : tooBig();
      throw e;
    }
    if (out.length !== hit.size) throw new Error(`${name} came out the wrong size.`);
    return out;
  }
  throw new Error(`${name} uses a zip compression this server can't read (method ${hit.method}).`);
}
