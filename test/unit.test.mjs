// Offline tests: no network. Run with `npm test`.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { decodeCursor, encodeCursor, ModelSearch, parseModelUrl } from "../dist/service.js";
import { htmlToText, previewUrl, sniffImageType, videoLinks } from "../dist/text.js";
import { SiteError } from "../dist/types.js";
import { Vault } from "../dist/vault.js";
import { createWebHandler } from "../dist/web.js";

test("model page URLs from all three sites", () => {
  assert.deepEqual(parseModelUrl("https://www.printables.com/model/543553-gridfinity-box"), { site: "printables", id: "543553" });
  assert.deepEqual(parseModelUrl("https://makerworld.com/en/models/1685835-lightest?from=search"), { site: "makerworld", id: "1685835" });
  assert.deepEqual(parseModelUrl("https://www.thingiverse.com/thing:3044186/files"), { site: "thingiverse", id: "3044186" });
  assert.equal(parseModelUrl("https://example.com/model/1"), undefined);
  assert.equal(parseModelUrl("not a url"), undefined);
});

test("html to text keeps structure and links", () => {
  const t = htmlToText('<h2>Print</h2><p>Use <b>PLA</b> &amp; 3 walls.</p><ul><li>one</li><li>two</li></ul><a href="https://x.y/z">guide</a>');
  assert.match(t, /## Print/);
  assert.match(t, /Use PLA & 3 walls\./);
  assert.match(t, /- one\n- two/);
  assert.match(t, /guide \(https:\/\/x\.y\/z\)/);
});

test("video links are found and de-duplicated", () => {
  const v = videoLinks('<iframe src="https://www.youtube.com/embed/abcDEF123"></iframe> https://youtu.be/xyz12345 https://www.youtube.com/embed/abcDEF123 https://cdn.example/clip.mp4');
  assert.deepEqual(v.sort(), ["https://cdn.example/clip.mp4", "https://www.youtube.com/embed/abcDEF123", "https://youtu.be/xyz12345"].sort());
});

test("preview URLs use each CDN's resize", () => {
  assert.match(previewUrl("https://makerworld.bblmw.com/makerworld/model/X/design/a.png"), /x-oss-process=image\/resize,w_1024/);
  assert.equal(
    previewUrl("https://media.printables.com/media/prints/1/images/2_x/photo.jpg", 800),
    "https://media.printables.com/media/prints/1/images/2_x/thumbs/inside/1280x960/jpg/photo.webp",
  );
  assert.equal(previewUrl("https://other.example/a.png"), "https://other.example/a.png");
});

test("image sniffing", () => {
  assert.equal(sniffImageType(Buffer.from("89504e470d0a1a0a0000000d", "hex")), "image/png");
  assert.equal(sniffImageType(Buffer.from("ffd8ffe000104a4649460001", "hex")), "image/jpeg");
  assert.equal(sniffImageType(Buffer.from("RIFF0000WEBPVP8 ")), "image/webp");
  assert.equal(sniffImageType(Buffer.from("<html>hello world")), undefined);
});

test("search cursors round-trip and reject junk", () => {
  const c = encodeCursor({ printables: "10", makerworld: "10" });
  assert.deepEqual(decodeCursor(c), { printables: "10", makerworld: "10" });
  assert.throws(() => decodeCursor("%%%"));
});

test("vault encrypts, persists and detects a wrong key", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ms-"));
  const file = path.join(dir, "s.enc");
  const key = Buffer.alloc(32, 7);
  const v = new Vault(file, key);
  await v.set("makerworld", { token: "secret-token-value", account: "me", savedAt: 1 });
  assert.ok(!readFileSync(file).toString("latin1").includes("secret-token-value"));
  assert.equal((await new Vault(file, key).get("makerworld")).token, "secret-token-value");
  await assert.rejects(new Vault(file, Buffer.alloc(32, 8)).get("makerworld"), /key/);
  writeFileSync(file, Buffer.concat([readFileSync(file).subarray(0, 40), Buffer.from("x")]));
  await assert.rejects(new Vault(file, key).get("makerworld"));
});

function fakeAdapter(id, behaviour) {
  return {
    id,
    label: id,
    async search(_q, opts) {
      if (behaviour === "fail") throw new SiteError(id, "nope", "blocked");
      const start = Number(opts.cursor ?? 0);
      return { items: [1, 2].map((n) => ({ site: id, id: String(start + n), url: "", title: `${id} ${start + n}`, stats: {} })), total: 4, next: start < 2 ? String(start + 2) : undefined };
    },
    async status() {
      return { site: id, signedIn: false, note: "" };
    },
  };
}

test("combined search interleaves sites and reports failures per site", async () => {
  const svc = new ModelSearch([fakeAdapter("printables"), fakeAdapter("makerworld"), fakeAdapter("thingiverse", "fail")]);
  const r = await svc.search("x", { limit: 2 });
  assert.deepEqual(r.results.map((m) => m.title), ["printables 1", "makerworld 1", "printables 2", "makerworld 2"]);
  const tv = r.sites.find((s) => s.site === "thingiverse");
  assert.equal(tv.ok, false);
  assert.equal(tv.errorCode, "blocked");
  const page2 = await svc.search("x", { limit: 2, cursor: r.next });
  assert.deepEqual(page2.results.map((m) => m.id), ["3", "3", "4", "4"]);
  assert.equal(page2.next, undefined);
});

async function withWeb(fn) {
  const svc = new ModelSearch([fakeAdapter("printables"), fakeAdapter("makerworld"), fakeAdapter("thingiverse")]);
  const tv = { oauth: {}, authorizeUrl: () => "https://www.thingiverse.com/login/oauth/authorize" };
  const handler = createWebHandler(svc, {}, tv, { passphrase: "correct horse battery", cookieKey: Buffer.alloc(32, 1), secureCookie: false });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.close();
  }
}

test("web page is locked until the passphrase is given", async () => {
  await withWeb(async (base) => {
    assert.equal((await fetch(`${base}/api/status`)).status, 401);
    const noHeader = await fetch(`${base}/api/login`, { method: "POST", body: JSON.stringify({ passphrase: "correct horse battery" }) });
    assert.equal(noHeader.status, 403);
    const crossSite = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "x-requested-with": "model-search", origin: "https://evil.example" },
      body: JSON.stringify({ passphrase: "correct horse battery" }),
    });
    assert.equal(crossSite.status, 403);
    const wrong = await fetch(`${base}/api/login`, { method: "POST", headers: { "x-requested-with": "model-search" }, body: JSON.stringify({ passphrase: "nope" }) });
    assert.equal(wrong.status, 401);
    const good = await fetch(`${base}/api/login`, { method: "POST", headers: { "x-requested-with": "model-search" }, body: JSON.stringify({ passphrase: "correct horse battery" }) });
    assert.equal(good.status, 200);
    const cookie = good.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    const status = await fetch(`${base}/api/status`, { headers: { cookie: cookie.split(";")[0] } });
    assert.equal(status.status, 200);
    const forged = await fetch(`${base}/api/status`, { headers: { cookie: "ms_session=99999999999999.AAAA" } });
    assert.equal(forged.status, 401);
    const viaProxy = await fetch(`${base}/api/login`, { method: "POST", headers: { "x-requested-with": "model-search", "x-forwarded-proto": "https" }, body: JSON.stringify({ passphrase: "correct horse battery" }) });
    assert.match(viaProxy.headers.get("set-cookie"), /; Secure/);
    assert.doesNotMatch(cookie, /; Secure/);
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
  });
});

test("thingiverse callback refuses a state it did not issue", async () => {
  await withWeb(async (base) => {
    const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "x-requested-with": "model-search" }, body: JSON.stringify({ passphrase: "correct horse battery" }) });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const r = await fetch(`${base}/auth/thingiverse/callback?code=abc&state=forged`, { headers: { cookie }, redirect: "manual" });
    assert.equal(r.status, 302);
    assert.match(decodeURIComponent(r.headers.get("location")), /did not match/);
  });
});

test("platform sign-in mode trusts only the platform's user header", async () => {
  const svc = new ModelSearch([fakeAdapter("printables")]);
  const handler = createWebHandler(svc, {}, { oauth: {} }, { platformAuth: true, cookieKey: Buffer.alloc(32, 1), secureCookie: true });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/status`)).status, 401);
    assert.equal((await fetch(`${base}/api/status`, { headers: { cookie: "ms_session=1.x" } })).status, 401);
    assert.equal((await fetch(`${base}/api/status`, { headers: { "x-auth-user": "adam" } })).status, 200);
  } finally {
    server.close();
  }
});
