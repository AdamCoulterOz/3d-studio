// Reads files out of a zip held in memory (a .3mf is one). Only what a sliced plate needs:
// stored and deflated entries, no encryption, no zip64.

const u16 = (v, at) => v.getUint16(at, true), u32 = (v, at) => v.getUint32(at, true);

/** The entries of a zip: name -> { method, packed, size, at } where `at` is the entry's local header. */
export function entries(buffer) {
  const v = new DataView(buffer), out = new Map();
  // The directory's end record is in the last 64 KB, before an optional comment.
  let end = -1;
  for (let i = buffer.byteLength - 22, stop = Math.max(0, buffer.byteLength - 65557); i >= stop; i--) if (u32(v, i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error("This file is not a zip.");
  const count = u16(v, end + 10);
  let at = u32(v, end + 16);
  const text = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (at + 46 > buffer.byteLength || u32(v, at) !== 0x02014b50) throw new Error("This zip's list of files is damaged.");
    const nameLen = u16(v, at + 28), extraLen = u16(v, at + 30), noteLen = u16(v, at + 32);
    const name = text.decode(new Uint8Array(buffer, at + 46, nameLen));
    out.set(name, { name, method: u16(v, at + 10), packed: u32(v, at + 20), size: u32(v, at + 24), at: u32(v, at + 42), locked: (u16(v, at + 8) & 1) === 1 });
    at += 46 + nameLen + extraLen + noteLen;
  }
  return out;
}

/** One entry's bytes, unpacked. */
export async function read(buffer, entry) {
  const v = new DataView(buffer);
  if (entry.locked) throw new Error(`${entry.name} is encrypted.`);
  if (entry.at + 30 > buffer.byteLength || u32(v, entry.at) !== 0x04034b50) throw new Error(`${entry.name} is damaged.`);
  const start = entry.at + 30 + u16(v, entry.at + 26) + u16(v, entry.at + 28);
  if (start + entry.packed > buffer.byteLength) throw new Error(`${entry.name} is cut short.`);
  const packed = new Uint8Array(buffer, start, entry.packed);
  if (entry.method === 0) return packed;
  if (entry.method !== 8) throw new Error(`${entry.name} is packed in a way this page can't read.`);
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export const readText = async (buffer, entry) => new TextDecoder().decode(await read(buffer, entry));
