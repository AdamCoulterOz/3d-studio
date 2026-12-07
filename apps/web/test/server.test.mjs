// The static server: serves public/, refuses anything else, and (for local work) hands app paths on.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHandler, parseDevApps } from "../dist/index.js";

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((ok) => server.close(ok)) };
}

test("serves the page and its files with a content security policy", async () => {
  const s = await listen(createHandler({ publicDir }));
  try {
    const page = await fetch(s.url + "/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
    assert.match(await page.text(), /<script type="module" src="app\.js">/);
    for (const f of ["/app.js", "/lib.js", "/state.js", "/studio.css", "/views/browse.js", "/views/design.js", "/views/preview.js", "/lib/gcode.js", "/lib/gcode-worker.js", "/lib/toolpath.js", "/lib/zip.js", "/icon.svg"]) {
      const r = await fetch(s.url + f);
      assert.equal(r.status, 200, f);
    }
    assert.match((await fetch(s.url + "/app.js")).headers.get("content-type"), /javascript/);
    assert.equal((await fetch(s.url + "/healthz")).status, 200);
  } finally { await s.close(); }
});

test("refuses paths outside public/, dot files and changes", async () => {
  const s = await listen(createHandler({ publicDir }));
  try {
    for (const p of ["/..%2fpackage.json", "/%2e%2e/package.json", "/.env", "/views/", "/views/../../package.json", "/nope.js", "/%E0%A4%A"]) {
      const r = await fetch(s.url + p);
      assert.ok(r.status === 404 || r.status === 400, `${p} -> ${r.status}`);
    }
    assert.equal((await fetch(s.url + "/", { method: "POST" })).status, 405);
    // Without dev apps, an app's path is just a missing file: lab-app routes those in production.
    assert.equal((await fetch(s.url + "/workspace/api/workspaces")).status, 404);
  } finally { await s.close(); }
});

test("dev apps: hands an app's path to the local app, without the prefix", async () => {
  const app = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ url: req.url, prefix: req.headers["x-forwarded-prefix"], method: req.method }));
  });
  const s = await listen(createHandler({ publicDir, devApps: parseDevApps(`workspace=${app.url}, bad name=x`) }));
  try {
    const r = await (await fetch(s.url + "/workspace/api/w/abc/file?path=sources%2Fa%20b.stl", { method: "POST", body: "x" })).json();
    assert.deepEqual(r, { url: "/api/w/abc/file?path=sources%2Fa%20b.stl", prefix: "/workspace", method: "POST" });
    assert.equal((await fetch(s.url + "/browse/api/status")).status, 404);
  } finally { await s.close(); await app.close(); }
});

test("dev apps: a stopped app answers 502", async () => {
  const s = await listen(createHandler({ publicDir, devApps: parseDevApps("print=http://127.0.0.1:9") }));
  try { assert.equal((await fetch(s.url + "/print/api/queue")).status, 502); } finally { await s.close(); }
});
