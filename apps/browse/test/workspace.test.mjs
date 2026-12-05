import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { addToWorkspace, defaultFiles } from "../dist/to-workspace.js";
import { WorkspaceStore } from "@studio/workspace-store";
import { createWebHandler } from "../dist/web.js";

const FILES = [
  { id: "f1", name: "body.stl", kind: "model" },
  { id: "f2", name: "plate.3mf", kind: "profile" },
  { id: "f3", name: "all.zip", kind: "pack" },
  { id: "f4", name: "a1.gcode", kind: "gcode" },
];
const BYTES = { f1: "solid body", f2: "3mf bytes", f3: "zip", f4: "G1" };

function fakeSearch() {
  const adapter = {
    files: async () => FILES,
    details: async () => ({ title: "Cable clip", url: "https://www.printables.com/model/1", license: "CC BY" }),
  };
  return {
    site: () => adapter,
    cancelled: [],
    openFile: async function (_s, _id, fileId) { return {
      link: { name: FILES.find((f) => f.id === fileId).name },
      cancel: async () => { this.cancelled.push(fileId); },
      size: BYTES[fileId].length,
      bytes: (async function* () { yield Buffer.from(BYTES[fileId]); })(),
    }; },
  };
}

async function withWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "browse-ws-"));
  const owner = new WorkspaceStore(root, "workspace");
  const w = await owner.create("Cable tidy");
  return { root, id: w.id, store: new WorkspaceStore(root, "browse") };
}

test("default files are models and profiles, else the pack", () => {
  assert.deepEqual(defaultFiles(FILES).map((f) => f.id), ["f1", "f2"]);
  assert.deepEqual(defaultFiles(FILES.slice(2)).map((f) => f.id), ["f3"]);
  const locked = [{ ...FILES[0], unavailable: "protected" }, FILES[1]];
  assert.deepEqual(defaultFiles(locked).map((f) => f.id), ["f2"]);
});

test("adds files to sources/ with where they came from, and refuses unknown workspaces", async () => {
  const { root, id, store } = await withWorkspace();
  const r = await addToWorkspace(fakeSearch(), store, { site: "printables", id: "1", workspace: id }, 1000);
  assert.deepEqual(r.added.map((a) => a.path), ["sources/body.stl", "sources/plate.3mf"]);
  assert.equal(await fs.readFile(path.join(root, id, "sources/body.stl"), "utf8"), "solid body");
  const log = (await fs.readFile(path.join(root, id, "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(log[0].app, "browse");
  assert.equal(log[0].source.title, "Cable clip");
  assert.equal(log[0].source.license, "CC BY");
  // A second add never overwrites; a too-big file is skipped, not fatal.
  const svc = fakeSearch();
  const again = await addToWorkspace(svc, store, { site: "printables", id: "1", workspace: id, fileIds: ["f1", "f4"] }, 5);
  assert.deepEqual(again.added.map((a) => a.path), ["sources/a1.gcode"]);
  assert.equal(again.skipped[0].file_id, "f1");
  assert.deepEqual(svc.cancelled, ["f1"], "an oversized download is dropped, not read");
  // Adding the same files again points to the copies already there.
  const third = await addToWorkspace(fakeSearch(), store, { site: "printables", id: "1", workspace: id }, 1000);
  assert.deepEqual(third.added, []);
  assert.deepEqual(third.already.map((a) => a.path), ["sources/body.stl", "sources/plate.3mf"]);
  assert.equal((await store.files(id, "sources")).length, 3);
  await assert.rejects(addToWorkspace(fakeSearch(), store, { site: "printables", id: "1", workspace: "no-such-ws" }, 1000), /no workspace/);
  await assert.rejects(addToWorkspace(fakeSearch(), store, { site: "printables", id: "1", workspace: id, fileIds: ["zz"] }, 1000), /No file zz/);
});

test("web page lists workspaces and adds files, same-site only", async () => {
  const { root, id, store } = await withWorkspace();
  const handler = createWebHandler(fakeSearch(), {}, { oauth: {} }, { cookieKey: Buffer.alloc(32), secureCookie: false, workspaces: store, maxWorkspaceFileBytes: 1000 });
  const s = createServer(handler).listen(0);
  const url = `http://127.0.0.1:${s.address().port}`;
  try {
    const list = await (await fetch(`${url}/api/workspaces`)).json();
    assert.equal(list.available, true);
    assert.equal(list.workspaces[0].id, id);
    const body = JSON.stringify({ site: "printables", id: "1", workspace: id, files: ["f2"] });
    assert.equal((await fetch(`${url}/api/workspace/add`, { method: "POST", body })).status, 403);
    const r = await (await fetch(`${url}/api/workspace/add`, { method: "POST", headers: { "x-requested-with": "model-search" }, body })).json();
    assert.deepEqual(r.added.map((a) => a.path), ["sources/plate.3mf"]);
    assert.ok((await fs.stat(path.join(root, id, "sources/plate.3mf"))).isFile());
  } finally {
    s.close();
  }
});
