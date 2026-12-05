import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { WorkspaceStore, WorkspaceError, checkPath, newId, validId, safeFileName } from "../dist/index.js";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "ws-"));
const bytes = (s) => Readable.from([Buffer.from(s)]);
const sha = (s) => createHash("sha256").update(s).digest("hex");

test("IDs are readable and valid", () => {
  const id = newId("Headphone Stand (v2)!");
  assert.match(id, /^headphone-stand-v2-[a-z0-9]{4}$/);
  assert.ok(validId(id));
  assert.ok(validId(newId("!!!")));
  for (const bad of ["", "-a", "a-", "a--b", "A", "a/b", "..", "x".repeat(49)]) assert.equal(validId(bad), false, bad);
});

test("paths must stay inside a workspace folder", () => {
  assert.deepEqual(checkPath("sources/a.stl").parts, ["sources", "a.stl"]);
  assert.equal(checkPath("design/sub/b.py").folder, "design");
  for (const bad of ["a.stl", "other/a.stl", "sources", "sources/", "sources/../x", "sources/.hidden", "sources/a\\b", "/sources/a", "sources//a"]) {
    assert.throws(() => checkPath(bad), WorkspaceError, bad);
  }
  assert.equal(safeFileName("../../etc/passwd"), "passwd");
  assert.equal(safeFileName(".hidden.stl"), "hidden.stl");
});

test("create, add, list, rename, delete", async () => {
  const root = await tmp();
  const store = new WorkspaceStore(root, "test");
  const w = await store.create("Bracket", "for the shelf");
  assert.equal((await store.get(w.id)).notes, "for the shelf");
  const a = await store.addFile(w.id, "sources", "part.stl", bytes("solid x"), { maxBytes: 100, source: { url: "https://e.com/p" } });
  assert.deepEqual(a, { path: "sources/part.stl", size: 7, sha256: sha("solid x") });
  const b = await store.addFile(w.id, "sources", "part.stl", bytes("solid y"), { maxBytes: 100 });
  assert.equal(b.path, "sources/part-2.stl", "never replaces an existing file");
  const files = await store.files(w.id);
  assert.equal(files.length, 2);
  const first = files.find((f) => f.path === "sources/part.stl");
  assert.equal(first.sha256, sha("solid x"));
  assert.deepEqual(first.source, { url: "https://e.com/p" });
  assert.equal(first.added_by, "test");
  assert.equal((await store.sha256(w.id, "sources/part-2.stl")), sha("solid y"));
  const [listed] = await store.list();
  assert.equal(listed.files, 2);
  await store.rename(w.id, "Shelf bracket");
  assert.equal((await store.get(w.id)).name, "Shelf bracket");
  await assert.rejects(store.addFile(w.id, "sources", "big.bin", bytes("x".repeat(101)), { maxBytes: 100 }), /larger/);
  await assert.rejects(store.addFile(w.id, "sources", "c.stl", bytes("abc"), { maxBytes: 100, expectSha256: sha("nope") }), /SHA-256/);
  assert.equal((await store.files(w.id)).length, 2, "refused files leave nothing behind");
  assert.deepEqual((await fs.readdir(path.join(root, w.id, "sources"))).filter((n) => n.startsWith(".")), []);
  await store.delete(w.id);
  assert.deepEqual(await store.list(), []);
  await assert.rejects(store.get(w.id), /no workspace/);
});

test("links and foreign folders are refused", async () => {
  const root = await tmp();
  const store = new WorkspaceStore(root, "test");
  const w = await store.create("Links");
  const outside = await tmp();
  await fs.symlink(outside, path.join(root, w.id, "design", "out"));
  await assert.rejects(store.resolve(w.id, "design/out/x.stl"), /link/);
  await fs.mkdir(path.join(root, "not-a-workspace"));
  await assert.rejects(store.get("not-a-workspace"), /no workspace/);
  assert.equal((await store.list()).length, 1);
});

test("concurrent adds of one name keep both files; a linked log is refused", async () => {
  const root = await tmp();
  const store = new WorkspaceStore(root, "test");
  const w = await store.create("Race");
  const slow = (s) => Readable.from((async function* () { await new Promise((r) => setTimeout(r, 30)); yield Buffer.from(s); })());
  const [a, b] = await Promise.all([
    store.addFile(w.id, "sources", "same.stl", slow("one"), { maxBytes: 100 }),
    store.addFile(w.id, "sources", "same.stl", slow("two"), { maxBytes: 100 }),
  ]);
  assert.deepEqual([a.path, b.path].sort(), ["sources/same-2.stl", "sources/same.stl"]);
  const outside = path.join(root, "outside.jsonl");
  await fs.writeFile(outside, JSON.stringify({ secret: 1 }) + "\n");
  await fs.rm(path.join(root, w.id, "log.jsonl"));
  await fs.symlink(outside, path.join(root, w.id, "log.jsonl"));
  await assert.rejects(store.log(w.id), WorkspaceError);
});

test("adding a file whose bytes are already in the folder points to that file instead", async () => {
  const root = await tmp();
  const store = new WorkspaceStore(root, "test");
  const w = await store.create("Dedupe");
  const a = await store.addFile(w.id, "sources", "tray.3mf", bytes("tray"), { maxBytes: 100 });
  const again = await store.addFile(w.id, "sources", "tray.3mf", bytes("tray"), { maxBytes: 100 });
  assert.deepEqual(again, { ...a, existing: true });
  // A different name with the same bytes is still the same file.
  assert.equal((await store.addFile(w.id, "sources", "Tray copy.3mf", bytes("tray"), { maxBytes: 100 })).path, "sources/tray.3mf");
  // Same size, other bytes: a new file. A file changed on disk since the log is hashed again, not trusted.
  assert.equal((await store.addFile(w.id, "sources", "tray.3mf", bytes("TRAY"), { maxBytes: 100 })).path, "sources/tray-2.3mf");
  await fs.writeFile(path.join(root, w.id, "sources", "tray.3mf"), "edit");
  const fresh = await store.addFile(w.id, "sources", "tray.3mf", bytes("tray"), { maxBytes: 100 });
  assert.equal(fresh.existing, undefined);
  assert.equal(fresh.path, "sources/tray-3.3mf");
  // Only the folder it goes into counts.
  await store.addFile(w.id, "design", "x.stl", bytes("same"), { maxBytes: 100 });
  assert.equal((await store.addFile(w.id, "sources", "x.stl", bytes("same"), { maxBytes: 100 })).existing, undefined);
  assert.equal((await store.log(w.id)).filter((e) => e.action === "add").length, 5, "a skipped copy adds no log line");
  assert.deepEqual((await fs.readdir(path.join(root, w.id, "sources"))).filter((n) => n.startsWith(".")), []);
});

test("removing a file moves it to the bin and logs it", async () => {
  const root = await tmp();
  const store = new WorkspaceStore(root, "test");
  const w = await store.create("Remove");
  await store.addFile(w.id, "sources", "a.stl", bytes("aaa"), { maxBytes: 100 });
  const r = await store.removeFile(w.id, "sources/a.stl");
  assert.deepEqual(await store.files(w.id), []);
  assert.equal(await fs.readFile(r.trashed, "utf8"), "aaa");
  assert.ok(r.trashed.startsWith(path.join(root, ".trash", w.id)));
  assert.equal((await store.log(w.id)).at(-1).action, "remove");
  await assert.rejects(store.removeFile(w.id, "sources/a.stl"), /no file/);
  await assert.rejects(store.removeFile(w.id, "sources/../log.jsonl"), WorkspaceError);
  assert.equal((await store.list()).length, 1, "the bin is not a workspace");
  // Adding the same bytes again after a delete makes a new file.
  assert.equal((await store.addFile(w.id, "sources", "a.stl", bytes("aaa"), { maxBytes: 100 })).existing, undefined);
});
