import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createServer } from "node:http";
import net from "node:net";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WorkspaceStore, WorkspaceError } from "@studio/workspace-store";
import { buildMcpServer } from "../dist/mcp.js";
import { createWebHandler } from "../dist/web.js";
import { uploadCallback } from "../dist/uploads.js";
import { isPublicAddress, pinnedLookup } from "../dist/fetch.js";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "ws-"));
const bytes = (s) => Readable.from([Buffer.from(s)]);
const sha = (s) => createHash("sha256").update(s).digest("hex");

test("public address check", () => {
  for (const ip of ["10.0.0.1", "192.168.0.134", "127.0.0.1", "100.101.204.85", "169.254.1.1", "::1", "fd00::1", "::ffff:192.168.0.1"]) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ["1.1.1.1", "142.250.70.14", "2606:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
});

async function client(opts) {
  const server = buildMcpServer(opts);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "t", version: "1" });
  await c.connect(b);
  return c;
}

test("MCP tools", async () => {
  const root = await tmp();
  const store = new WorkspaceStore(root, "workspace");
  const c = await client({ store, maxFileBytes: 1000, maxInlineBytes: 1000, webUrl: "https://workspace.example" });
  const tools = (await c.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ["workspace_create", "workspace_delete", "workspace_files", "workspace_import_url", "workspace_list", "workspace_read", "workspace_rename", "workspace_upload_link"]);
  const made = (await c.callTool({ name: "workspace_create", arguments: { name: "Test job" } })).structuredContent;
  assert.match(made.workspace, /^test-job-/);
  assert.equal(made.web_url, `https://workspace.example/#/w/${made.workspace}`);
  await store.addFile(made.workspace, "design", "a.py", bytes("print(1)"), { maxBytes: 100 });
  const files = (await c.callTool({ name: "workspace_files", arguments: { workspace: made.workspace } })).structuredContent.files;
  assert.equal(files[0].path, "design/a.py");
  const read = await c.callTool({ name: "workspace_read", arguments: { workspace: made.workspace, path: "design/a.py" } });
  assert.equal(read.content[0].text, "print(1)");
  const bad = await c.callTool({ name: "workspace_read", arguments: { workspace: made.workspace, path: "../x" } });
  assert.ok(bad.isError);
  const noLab = await c.callTool({ name: "workspace_upload_link", arguments: { workspace: made.workspace, filename: "x.stl" } });
  assert.ok(noLab.isError);
  const privateUrl = await c.callTool({ name: "workspace_import_url", arguments: { workspace: made.workspace, url: "https://127.0.0.1/x.stl" } });
  assert.ok(privateUrl.isError);
  assert.match(privateUrl.content[0].text, /public/);
  const del = await c.callTool({ name: "workspace_delete", arguments: { workspace: made.workspace, confirm: true } });
  assert.ok(!del.isError);
});

function listen(handler) {
  return new Promise((resolve) => {
    const s = createServer(handler).listen(0, "127.0.0.1", () => resolve({ s, url: `http://127.0.0.1:${s.address().port}` }));
  });
}

test("web page: create, upload, download, and same-site checks", async () => {
  const root = await tmp();
  const store = new WorkspaceStore(root, "workspace");
  const { s, url } = await listen(createWebHandler(store, { maxFileBytes: 1000 }));
  try {
    const refused = await fetch(`${url}/api/workspaces`, { method: "POST", body: JSON.stringify({ name: "x" }) });
    assert.equal(refused.status, 403);
    const cross = await fetch(`${url}/api/workspaces`, { method: "POST", headers: { "x-studio": "1", origin: "https://evil.example" }, body: JSON.stringify({ name: "x" }) });
    assert.equal(cross.status, 403);
    const made = await (await fetch(`${url}/api/workspaces`, { method: "POST", headers: { "x-studio": "1" }, body: JSON.stringify({ name: "Web job" }) })).json();
    const up = await fetch(`${url}/api/w/${made.id}/upload?filename=${encodeURIComponent("../part.stl")}`, { method: "POST", headers: { "x-studio": "1" }, body: "solid web" });
    assert.equal((await up.json()).path, "sources/part.stl");
    const dl = await fetch(`${url}/api/w/${made.id}/file?path=sources/part.stl`);
    assert.equal(await dl.text(), "solid web");
    assert.match(dl.headers.get("content-disposition"), /attachment/);
    const info = await (await fetch(`${url}/api/w/${made.id}`)).json();
    assert.equal(info.files.length, 1);
    assert.equal(info.log.length, 1);
    const escape = await fetch(`${url}/api/w/${made.id}/file?path=../workspace.json`);
    assert.equal(escape.status, 400);
    // The same bytes again point to the file already there; then delete it (sources/ only).
    const again = await (await fetch(`${url}/api/w/${made.id}/upload?filename=copy.stl`, { method: "POST", headers: { "x-studio": "1" }, body: "solid web" })).json();
    assert.deepEqual([again.path, again.existing], ["sources/part.stl", true]);
    const del = (p, h = { "x-studio": "1" }) => fetch(`${url}/api/w/${made.id}/remove`, { method: "POST", headers: h, body: JSON.stringify({ path: p }) });
    assert.equal((await del("sources/part.stl", {})).status, 403);
    assert.equal((await del("design/x.stl")).status, 400);
    assert.equal((await del("sources/part.stl")).status, 200);
    assert.equal((await (await fetch(`${url}/api/w/${made.id}`)).json()).files.length, 0);
    assert.equal((await del("sources/part.stl")).status, 404);
  } finally {
    s.close();
  }
});

test("lab-app upload callback", async () => {
  const root = await tmp();
  const incoming = await tmp();
  const store = new WorkspaceStore(root, "workspace");
  const w = await store.create("Uploads");
  const lab = { url: "http://lab", token: "secret-token", incoming, upload: "file" };
  const { s, url } = await listen(uploadCallback(lab, store, 1000));
  const call = async (token, meta) => fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(meta) });
  try {
    const saved = path.join(incoming, "part.stl");
    await fs.writeFile(saved, "solid up");
    const meta = { upload: "file", id: "u1", params: { workspace: w.id, filename: "part.stl" }, filename: "part.stl", size: 8, sha256: sha("solid up"), path: saved };
    assert.equal((await call("wrong", meta)).status, 401);
    const outside = await call("secret-token", { ...meta, path: "/etc/passwd" });
    assert.equal(outside.status, 400);
    const okRes = await call("secret-token", meta);
    const body = await okRes.json();
    assert.equal(okRes.status, 200);
    assert.equal(body.path, "sources/part.stl");
    await assert.rejects(fs.stat(saved), "incoming copy removed");
    const [f] = await store.files(w.id);
    assert.equal(f.sha256, sha("solid up"));
    await fs.writeFile(saved, "solid up");
    const badHash = await call("secret-token", { ...meta, sha256: sha("other") });
    assert.equal(badHash.status, 409);
  } finally {
    s.close();
  }
});

test("review fixes: concurrent uploads, linked log, bad URLs", async () => {
  const root = await tmp();
  const store = new WorkspaceStore(root, "workspace");
  const w = await store.create("Race");
  // Two uploads of the same name at once both keep their bytes.
  const slow = (s) => Readable.from((async function* () { await new Promise((r) => setTimeout(r, 30)); yield Buffer.from(s); })());
  const [a, b] = await Promise.all([
    store.addFile(w.id, "sources", "same.stl", slow("one"), { maxBytes: 100 }),
    store.addFile(w.id, "sources", "same.stl", slow("two"), { maxBytes: 100 }),
  ]);
  assert.deepEqual([a.path, b.path].sort(), ["sources/same-2.stl", "sources/same.stl"]);
  assert.equal((await store.files(w.id)).length, 2);
  // A log replaced by a link is refused, not followed.
  const outside = path.join(root, "outside.jsonl");
  await fs.writeFile(outside, JSON.stringify({ secret: 1 }) + "\n");
  await fs.rm(path.join(root, w.id, "log.jsonl"));
  await fs.symlink(outside, path.join(root, w.id, "log.jsonl"));
  await assert.rejects(store.log(w.id), WorkspaceError);
  // A request target that is not a URL gets 400 and the server keeps running.
  const { s, url } = await listen(createWebHandler(store, { maxFileBytes: 1000 }));
  try {
    const port = new URL(url).port;
    const raw = await new Promise((resolve) => {
      const sock = net.connect(Number(port), "127.0.0.1", () => sock.end("GET //[ HTTP/1.1\r\nHost: x\r\n\r\n"));
      let d = ""; sock.on("data", (c) => (d += c)); sock.on("end", () => resolve(d)); sock.on("error", () => resolve(d));
    });
    assert.match(raw, /^HTTP\/1.1 400/);
    assert.equal((await fetch(`${url}/healthz`)).status, 200);
  } finally {
    s.close();
  }
});

test("pinned lookup answers in list mode too", () => {
  const lookup = pinnedLookup({ address: "93.184.215.14", family: 4 });
  let got;
  lookup("x", { all: true }, (...a) => (got = a));
  assert.deepEqual(got, [null, [{ address: "93.184.215.14", family: 4 }]]);
  lookup("x", {}, (...a) => (got = a));
  assert.deepEqual(got, [null, "93.184.215.14", 4]);
});
