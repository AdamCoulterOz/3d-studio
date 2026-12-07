// Offline tests: no network. Run with `npm test`.
import { connect as netConnect } from "node:net";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { decodeCursor, encodeCursor, ModelSearch, parseModelUrl } from "../dist/service.js";
import { htmlToText, previewUrl, sniffImageType, videoLinks } from "../dist/text.js";
import { SiteError } from "../dist/types.js";
import { legacyHostId, Vault } from "../dist/vault.js";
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

test("sign-in file is private, persists, and keeps its host id", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ms-"));
  const v = await Vault.open(dir);
  await v.set("makerworld", { token: "secret-token-value", account: "me", savedAt: 1 });
  const file = path.join(dir, "sessions.json");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const again = await Vault.open(dir);
  assert.equal((await again.get("makerworld")).token, "secret-token-value");
  assert.match(again.hostId, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal(again.hostId, v.hostId);
  assert.equal(again.cookieKey.length, 32);
});

test("an old encrypted sessions.enc is brought over once with its key", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ms-"));
  const key = Buffer.alloc(32, 7);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(JSON.stringify({ thingiverse: { token: "tv", savedAt: 1 }, _meta: { version: 1 } })), c.final()]);
  writeFileSync(path.join(dir, "sessions.enc"), Buffer.concat([iv, c.getAuthTag(), body]));
  const v = await Vault.open(dir, key);
  assert.equal((await v.get("thingiverse")).token, "tv");
  assert.equal(v.hostId, legacyHostId(key));
  assert.ok(existsSync(path.join(dir, "sessions.enc.migrated")));
  assert.ok(!existsSync(path.join(dir, "sessions.enc")));
  // Without the key the old file is left alone.
  const dir2 = mkdtempSync(path.join(tmpdir(), "ms-"));
  writeFileSync(path.join(dir2, "sessions.enc"), Buffer.from("junk-but-kept"));
  const empty = await Vault.open(dir2);
  assert.equal(await empty.get("thingiverse"), undefined);
  assert.ok(existsSync(path.join(dir2, "sessions.enc")));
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
  const handler = createWebHandler(svc, {}, tv, { cookieKey: Buffer.alloc(32, 1), secureCookie: false });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.close();
  }
}

test("web API is open but refuses cross-site posts", async () => {
  await withWeb(async (base) => {
    assert.equal((await fetch(`${base}/api/status`)).status, 200);
    const noHeader = await fetch(`${base}/api/signout`, { method: "POST", body: JSON.stringify({ site: "makerworld" }) });
    assert.equal(noHeader.status, 403);
    const crossSite = await fetch(`${base}/api/signout`, {
      method: "POST",
      headers: { "x-requested-with": "model-search", origin: "https://evil.example" },
      body: JSON.stringify({ site: "makerworld" }),
    });
    assert.equal(crossSite.status, 403);
    assert.equal((await fetch(`${base}/api/login`, { method: "POST", headers: { "x-requested-with": "model-search" }, body: "{}" })).status, 404);
    // No page of its own: 3D Studio's web app (apps/web) draws the screens.
    assert.equal((await fetch(`${base}/`)).status, 404);
  });
});

test("thingiverse callback refuses a state it did not issue", async () => {
  await withWeb(async (base) => {
    const r = await fetch(`${base}/auth/thingiverse/callback?code=abc&state=forged`, { headers: { cookie: "ms_tv_state=forged.AAAA" }, redirect: "manual" });
    assert.equal(r.status, 302);
    // Back to the web app at the site's root, not to this app's own path.
    assert.match(r.headers.get("location"), /^\/#notice=/);
    assert.match(decodeURIComponent(r.headers.get("location")), /did not match/);
  });
});


test("chatgpt sign-in builds a PKCE request and refuses a state it did not issue", async () => {
  const { ChatGPT } = await import("../dist/chatgpt.js");
  const dir = mkdtempSync(path.join(tmpdir(), "ms-"));
  const g = new ChatGPT(await Vault.open(path.join(dir, "a")), "host-1");
  const u = new URL(await g.startSignIn());
  assert.equal(u.origin + u.pathname, "https://auth.openai.com/api/accounts/authorize");
  const q = u.searchParams;
  assert.equal(q.get("client_id"), "dynamic_agent_client");
  assert.equal(q.get("redirect_uri"), "http://127.0.0.1:1455/auth/callback");
  assert.equal(q.get("code_challenge_method"), "S256");
  assert.equal(q.get("ext_agent_host_id"), "host-1");
  assert.match(q.get("scope"), /chatgpt\.tokens\.use\.direct/);
  assert.match(q.get("scope"), /offline_access/);
  await assert.rejects(g.finishSignIn("http://127.0.0.1:1455/auth/callback?code=x&state=forged"), /expired|did not start/);
  await assert.rejects(g.finishSignIn("not a url"), /isn't an address/);
  await assert.rejects(g.bearer(), (e) => e.code === "not_signed_in");
  const withKey = new ChatGPT(await Vault.open(path.join(dir, "b")), "host-1", "sk-test");
  assert.deepEqual(await withKey.bearer(), { token: "sk-test", via: "api_key" });
});

test("summary cache follows title, description and files only", async () => {
  const { fingerprint, parseSse, Summarizer, SUMMARY_VERSION } = await import("../dist/summary.js");
  const files = [{ id: "b", name: "b.stl", size: 2 }, { id: "a", name: "a.stl", size: 1 }];
  const base = fingerprint({ title: "Box", description: "A box" }, files);
  assert.equal(fingerprint({ title: "Box", description: "A box" }, [...files].reverse()), base);
  assert.notEqual(fingerprint({ title: "Box 2", description: "A box" }, files), base);
  assert.notEqual(fingerprint({ title: "Box", description: "A box!" }, files), base);
  assert.notEqual(fingerprint({ title: "Box", description: "A box" }, files.slice(1)), base);

  const sse = 'event: x\ndata: {"type":"response.output_text.delta","delta":"{\\"a\\":"}\n\ndata: {"type":"response.output_text.delta","delta":"1}"}\n\n';
  assert.deepEqual(parseSse(sse), { output: '{"a":1}' });
  assert.equal(parseSse('data: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"x"}}}\n\n').error.code, "subscription_sharing_usage_limit_exceeded");

  const dir = mkdtempSync(path.join(tmpdir(), "ms-"));
  const adapter = {
    ...fakeAdapter("printables"),
    async details(id) { return { site: "printables", id, url: "", title: "Box", description: "A box", stats: {}, images: [], videos: [] }; },
    async files() { return files; },
    async comments() { throw new Error("comments should not be read on a cache hit"); },
  };
  writeFileSync(path.join(dir, "summaries.json"), JSON.stringify({ "printables:1": { version: SUMMARY_VERSION, fingerprint: base, createdAt: "2026-12-03T00:00:00Z", model: "m", summary: { title: "Box" } } }));
  const s = new Summarizer(new ModelSearch([adapter]), { bearer: async () => { throw new Error("AI should not be called on a cache hit"); } }, dir);
  const r = await s.summarize("printables", "1");
  assert.equal(r.cached, true);
  assert.equal(r.summary.title, "Box");
  assert.equal((await s.cached("printables", "1")).cached, true);
});

test("a saved summary is handed back without the AI, and nothing is read when none is saved", async () => {
  const { Summarizer, SUMMARY_VERSION } = await import("../dist/summary.js");
  const { fingerprint } = await import("../dist/summary.js");
  const files = [{ id: "a", name: "a.stl", size: 1 }];
  let reads = 0;
  const adapter = {
    ...fakeAdapter("printables"),
    async details(id) { reads++; return { site: "printables", id, url: "", title: "Box", description: "A box", stats: {}, images: [], videos: [] }; },
    async files() { return files; },
    async comments() { throw new Error("comments are never read for a saved summary"); },
  };
  const noAi = { bearer: async () => { throw new Error("the AI is never called for a saved summary"); } };
  const dir = mkdtempSync(path.join(tmpdir(), "ms-"));
  writeFileSync(path.join(dir, "summaries.json"), JSON.stringify({
    "printables:1": { version: SUMMARY_VERSION, fingerprint: fingerprint({ title: "Box", description: "A box" }, files), createdAt: "2026-12-03T00:00:00Z", model: "m", summary: { title: "Box" } },
    "printables:3": { version: SUMMARY_VERSION, fingerprint: "stale", createdAt: "2026-12-03T00:00:00Z", model: "m", summary: { title: "Old" } },
  }));
  const s = new Summarizer(new ModelSearch([adapter]), noAi, dir);
  assert.equal((await s.saved([{ site: "printables", id: "1" }])).summary.title, "Box");
  assert.equal(await s.saved([{ site: "printables", id: "3" }]), undefined, "a summary of an older listing is left out");
  reads = 0;
  assert.equal(await s.saved([{ site: "printables", id: "2" }]), undefined);
  assert.equal(reads, 0, "no saved summary means no site reads");

  // A summary saved while looking at one copy matches from the other copy too (copies in any order).
  const two = { ...adapter, async details(id) { return { site: "printables", id, url: "", title: `Box ${id}`, description: "A box", stats: {}, images: [], videos: [] }; } };
  const fp = (id) => fingerprint({ title: `Box ${id}`, description: "A box" }, files);
  const { createHash } = await import("node:crypto");
  const dir2 = mkdtempSync(path.join(tmpdir(), "ms-"));
  writeFileSync(path.join(dir2, "summaries.json"), JSON.stringify({
    "printables:4+printables:5": { version: SUMMARY_VERSION, fingerprint: createHash("sha256").update([fp("5"), fp("4")].sort().join("+")).digest("hex"), createdAt: "2026-12-03T00:00:00Z", model: "m", summary: { title: "Pair" } },
  }));
  const s2 = new Summarizer(new ModelSearch([two]), noAi, dir2);
  assert.equal((await s2.saved([{ site: "printables", id: "4" }, { site: "printables", id: "5" }])).summary.title, "Pair");
  assert.equal((await s2.saved([{ site: "printables", id: "5" }, { site: "printables", id: "4" }])).summary.title, "Pair");
});

test("model ids are read from both /models reply shapes", async () => {
  const { modelIds } = await import("../dist/summary.js");
  assert.deepEqual(modelIds({ models: [{ slug: "gpt-6.2-sol", visibility: "list" }, { slug: "hidden-one", visibility: "hide" }, { slug: "gpt-6.1-sol" }] }), ["gpt-6.2-sol", "gpt-6.1-sol"]);
  assert.deepEqual(modelIds({ data: [{ id: "a" }, { id: "b" }] }), ["a", "b"]);
  assert.deepEqual(modelIds({}), []);
});

test("a PNG's smaller copy is asked for under /png/", async () => {
  const { previewUrl } = await import("../dist/text.js");
  assert.equal(
    previewUrl("https://media.printables.com/media/prints/1/images/2_x/render.png", 800),
    "https://media.printables.com/media/prints/1/images/2_x/thumbs/inside/1280x960/png/render.webp",
  );
});

test("a .jpeg original's smaller copy is asked for under /jpeg/", async () => {
  const { previewUrl } = await import("../dist/text.js");
  assert.equal(
    previewUrl("https://media.printables.com/media/prints/1/images/2_x/image.JPEG", 800),
    "https://media.printables.com/media/prints/1/images/2_x/thumbs/inside/1280x960/jpeg/image.webp",
  );
});

test("the summary shape is valid for strict structured output", async () => {
  const { SUMMARY_SCHEMA, SUMMARY_VERSION } = await import("../dist/summary-schema.js");
  assert.ok(Number.isInteger(SUMMARY_VERSION));
  let objects = 0;
  (function walk(node, at) {
    if (!node || typeof node !== "object") return;
    const types = [].concat(node.type ?? []);
    if (types.includes("object")) {
      objects++;
      assert.equal(node.additionalProperties, false, `${at} must not allow extra fields`);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), `${at} must require every field`);
      for (const [k, v] of Object.entries(node.properties)) walk(v, `${at}.${k}`);
    }
    if (types.includes("array")) walk(node.items, `${at}[]`);
    if (node.enum) assert.ok(node.enum.length > 1 && new Set(node.enum).size === node.enum.length, `${at} choices`);
  })(SUMMARY_SCHEMA, "summary");
  assert.ok(objects > 8);
  for (const key of ["verdict", "print", "build", "design", "community", "choosing", "variants"]) assert.ok(SUMMARY_SCHEMA.properties[key], key);
  const variant = SUMMARY_SCHEMA.properties.variants.items.properties;
  for (const key of ["name", "listings", "files", "profiles"]) assert.ok(variant[key], `variant.${key}`);
  assert.ok(variant.profiles.items.properties.files, "profiles carry their own files");
  // OpenAI's strict mode allows at most 10 levels of nesting.
  const depth = (n) => !n || typeof n !== "object" ? 0 : n.properties ? 1 + Math.max(0, ...Object.values(n.properties).map(depth)) : n.items ? depth(n.items) : 0;
  assert.ok(depth(SUMMARY_SCHEMA) <= 10, `nesting ${depth(SUMMARY_SCHEMA)}`);
});

test("variants join the AI's names to the real listings, files and photos", async () => {
  const { resolveVariants, variantsForAgent } = await import("../dist/variants.js");
  const img = (u) => ({ url: u, kind: "image" });
  const copies = [
    { ref: { site: "printables", id: "1" }, detail: { site: "printables", id: "1", url: "https://p/1", title: "Case", author: { name: "Ann" }, stats: {}, images: [img("p1a"), img("p1b")], videos: [] },
      files: [{ id: "stl:10", name: "Front.stl", kind: "model" }, { id: "stl:11", name: "back.stl", kind: "model" }, { id: "gcode:12", name: "front_0.2mm_PETG.gcode", kind: "gcode" }] },
    { ref: { site: "makerworld", id: "9" }, detail: { site: "makerworld", id: "9", url: "https://m/9", title: "Case remix", stats: {}, images: [img("m9a"), img("p1a")], videos: [] },
      files: [
        { id: "profile:5", name: "X2D PETG.3mf", kind: "profile", details: { printer: "X2D, 0.4 mm nozzle", printTime: "3h 13m", weightGrams: 44, plates: 2, alsoFits: ["A1, 0.4 mm nozzle"], plateList: [{ index: 1, name: "front", objects: ["front"] }, { index: 2, name: "back" }], photos: ["https://m/p5.jpg"] } },
        { id: "profile:6", name: "A1 PLA.3mf", kind: "profile", details: {} },
        { id: "raw:case.stl", name: "case.stl", kind: "model", unavailable: "only in profiles" },
      ] },
    { ref: { site: "thingiverse", id: "7" }, detail: { site: "thingiverse", id: "7", url: "https://t/7", title: "Case", stats: {}, images: [img("t7")], videos: [] }, files: [{ id: "file:1", name: "front.stl", kind: "model" }] },
  ];
  const summary = { variants: [
    { name: "Original", summary: "The first one.", best_for: null, recommended: false, listings: ["printables:1", "Thingiverse:7", "nowhere:1"], details: [{ label: "Board", value: "Pi 4" }, { label: "", value: "x" }], hardware: ["2 x M3"], watch_outs: [],
      files: [{ listing: "printables:1", file_id: "", name: "front.STL", purpose: "Front", needed: "required", notes: null }, { listing: "printables:1", file_id: "nope", name: "missing.stl", purpose: "?", needed: "optional", notes: null }],
      profiles: [{ name: "MK4 PETG", listing: "printables:1", printer: "MK4", material: "PETG", layer_height: "0.2 mm", print_time: null, filament_used: null, plates: null, notes: null, files: [{ name: "front_0.2mm_PETG.gcode", purpose: "Front part" }] }] },
    { name: "Remix", summary: "With a screen.", best_for: "OLED", recommended: true, listings: ["makerworld:9"], details: [], hardware: [], watch_outs: ["Needs AMS"], files: [],
      profiles: [{ name: "X2D PETG", listing: "makerworld:9", printer: null, material: "PETG", layer_height: null, print_time: null, filament_used: null, plates: null, notes: null, files: [] }] },
  ] };
  const v = resolveVariants(summary, copies);
  assert.equal(v.length, 2);
  const [a, b] = v;
  assert.deepEqual(a.listings.map((l) => `${l.site}:${l.id}`), ["printables:1", "thingiverse:7"], "unknown keys are dropped, case is ignored");
  assert.deepEqual(a.details, [{ label: "Board", value: "Pi 4" }]);
  assert.equal(a.files[0].file.id, "stl:10", "names match without case");
  assert.equal(a.files[0].needed, "required");
  assert.deepEqual(a.files.map((f) => f.file.id), ["stl:10", "stl:11", "file:1"], "files the AI left out are kept under their listing's variant");
  assert.equal(a.profiles[0].files[0].file.id, "gcode:12");
  assert.deepEqual(a.photos.map((p) => p.url), ["p1a", "p1b", "t7"]);
  assert.equal(a.recommended, false);
  assert.equal(b.recommended, true);
  const x2d = b.profiles.find((p) => p.name === "X2D PETG");
  assert.equal(x2d.files[0].file.id, "profile:5", "a profile with no files named gets the file named like it");
  assert.equal(x2d.printer, "X2D, 0.4 mm nozzle", "facts the AI left empty come from the site");
  assert.equal(x2d.print_time, "3h 13m");
  assert.equal(x2d.plate_list.length, 2);
  assert.ok(b.profiles.some((p) => p.files[0].file.id === "profile:6"), "a profile the AI left out is still listed");
  assert.ok(b.files.some((f) => f.file.id === "raw:case.stl"));
  assert.deepEqual(b.photos.map((p) => p.url), ["m9a", "p1a", "https://m/p5.jpg"]);

  const agent = variantsForAgent(v);
  assert.equal(agent[1].profiles[0].files[0].file_id, "profile:5");
  assert.deepEqual(agent[1].profiles[0].plate_contents, ["front: front", "back"]);
  assert.equal(agent[1].files.find((f) => f.file_id === "raw:case.stl").unavailable, "only in profiles");
  assert.equal(agent[0].photo_count, 3);

  // A listing no variant claims still shows, and with no variants at all there is nothing to show.
  const only = resolveVariants({ variants: [{ name: "A", listings: ["printables:1"] }] }, copies);
  assert.deepEqual(only.map((x) => x.listings[0].site), ["printables", "makerworld", "thingiverse"]);
  assert.equal(only[0].recommended, true, "the first variant is recommended when none is");
  assert.deepEqual(resolveVariants({}, copies), []);

  // Files are found by id first (two files can share a name), and a shared file can sit in several variants.
  const twins = [{ ref: { site: "printables", id: "2" }, detail: { site: "printables", id: "2", url: "u", title: "Box", stats: {}, images: [], videos: [] },
    files: [{ id: "stl:1", name: "base.stl", kind: "model", note: "Small" }, { id: "stl:2", name: "base.stl", kind: "model", note: "Large" }, { id: "stl:3", name: "lid.stl", kind: "model" }] }];
  const [small, large] = resolveVariants({ variants: [
    { name: "Small", listings: ["printables:2"], files: [{ listing: "printables:2", file_id: "stl:1", name: "base.stl" }, { listing: "printables:2", file_id: "stl:3", name: "lid.stl" }] },
    { name: "Large", listings: ["printables:2"], files: [{ listing: "printables:2", file_id: "stl:2", name: "base.stl" }, { listing: "printables:2", file_id: "stl:3", name: "lid.stl" }] },
  ] }, twins);
  assert.deepEqual(small.files.map((f) => f.file.id), ["stl:1", "stl:3"]);
  assert.deepEqual(large.files.map((f) => f.file.id), ["stl:2", "stl:3"]);
});

test("the Saved list adds, keeps its order, and removes", async () => {
  const { SavedStore } = await import("../dist/saved.js");
  const dir = mkdtempSync(path.join(tmpdir(), "saved-"));
  const a = { site: "printables", id: "1", url: "https://x/1", title: "Box", stats: { likes: 2 }, description: "not kept" };
  const b = { site: "makerworld", id: "9", url: "https://x/9", title: "Hook", stats: {} };
  const s = new SavedStore(dir);
  await s.add(a);
  await s.add(b);
  const first = (await s.list()).find((m) => m.id === "1").savedAt;
  await s.add({ ...a, title: "Box v2" });
  const again = await new SavedStore(dir).list();
  assert.deepEqual(again.map((m) => `${m.site}:${m.id}`), ["makerworld:9", "printables:1"]);
  assert.equal(again[1].title, "Box v2");
  assert.equal(again[1].savedAt, first);
  assert.equal(again[1].description, undefined);
  assert.equal(await s.remove("printables", "1"), true);
  assert.equal(await s.remove("printables", "1"), false);
  assert.equal((await new SavedStore(dir).list()).length, 1);
});

test("two saves arriving together on a fresh Saved list both stick", async () => {
  const { SavedStore } = await import("../dist/saved.js");
  const dir = mkdtempSync(path.join(tmpdir(), "saved-"));
  const s = new SavedStore(dir);
  await Promise.all([
    s.add({ site: "printables", id: "1", url: "https://x/1", title: "A", stats: {} }),
    s.add({ site: "makerworld", id: "2", url: "https://x/2", title: "B", stats: {} }),
  ]);
  assert.equal((await new SavedStore(dir).list()).length, 2);
});

test("web page answers a request target URL can't parse with 400 and keeps running", async () => {
  await withWeb(async (base) => {
    const { port } = new URL(base);
    const raw = await new Promise((resolve, reject) => {
      const socket = netConnect(Number(port), "127.0.0.1", () => socket.end("GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"));
      let data = "";
      socket.on("data", (chunk) => (data += chunk));
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    assert.match(raw, /^HTTP\/1\.1 400/);
    assert.equal((await fetch(`${base}/api/status`)).status, 200);
  });
});
