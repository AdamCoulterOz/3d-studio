// Offline tests for cross-site duplicate matching. No network.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { dhash, hamming, Matcher, overlap, sameAuthor, normAuthor, scorePair, shingles, titleSimilarity, titleTokens, titlesClash, MATCH_SCORE } from "../dist/matcher.js";
import { combineResults } from "../dist/mcp.js";
import { ModelSearch } from "../dist/service.js";
import { createWebHandler } from "../dist/web.js";

const sim = (a, b) => titleSimilarity(titleTokens(a), titleTokens(b));

test("titles: same words in another order or with extra filler still match", () => {
  assert.ok(sim("Gridfinity Baseplate 4x4 - Magnet version", "gridfinity baseplates (magnet version) 4x4") >= 0.9);
  assert.ok(sim("Articulated Dragon", "Articulated Dragon - print in place, no supports!") >= 0.6);
  assert.ok(sim("Cable chain for Voron 2.4", "Phone stand") < 0.2);
  assert.equal(sim("", "x y"), 0);
});

test("designer names: same handle with different spacing or a suffix", () => {
  assert.ok(sameAuthor(normAuthor("Kinematic Digit"), normAuthor("kinematic_digit")));
  assert.ok(sameAuthor(normAuthor("ScopsOwl"), normAuthor("scopsowl3d")));
  assert.equal(sameAuthor(normAuthor("Bob"), normAuthor("Bobby Tables")), false);
});

test("descriptions: mostly shared text scores high, different text low", () => {
  const text = "This is a fully print in place articulated dragon with thirty segments that needs no supports and prints in about six hours on most printers";
  assert.ok(overlap(shingles(text), shingles(`${text} Thanks for looking!`)) > 0.8);
  assert.ok(overlap(shingles(text), shingles("A wall mount for a cordless drill battery with two screw holes and a little lip to hold it in place securely")) < 0.1);
});

test("picture hash: same photo resized and re-encoded is near, a different one is far", async () => {
  const w = 120, h = 90;
  const px = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3;
    px[i] = (x * 2) % 256; px[i + 1] = (y * 3) % 256; px[i + 2] = ((x * y) / 20) % 256;
  }
  const img = await sharp(px, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const smaller = await sharp(img).resize(60, 45).jpeg({ quality: 60 }).toBuffer();
  const flipped = await sharp(img).flop().png().toBuffer();
  const a = await dhash(img), b = await dhash(smaller), c = await dhash(flipped);
  assert.equal(a.length, 16);
  assert.ok(hamming(a, b) <= 6, `resized distance ${hamming(a, b)}`);
  assert.ok(hamming(a, c) > 12, `flipped distance ${hamming(a, c)}`);
  const blank = await sharp({ create: { width: 50, height: 50, channels: 3, background: "#808080" } }).png().toBuffer();
  assert.equal(await dhash(blank), "");
});

test("scoring needs more than one weak hint", () => {
  assert.ok(scorePair({ title: 0.95, author: true }).score >= MATCH_SCORE);
  assert.ok(scorePair({ title: 0.4, author: false, cover: 3 }).score >= MATCH_SCORE);
  assert.ok(scorePair({ title: 0.1, author: false, cover: 3 }).score < MATCH_SCORE, "a shared photo alone is not enough");
  assert.ok(scorePair({ title: 0.95, author: false }).score < MATCH_SCORE, "a shared title alone is not enough");
  assert.ok(scorePair({ title: 0, author: false, link: true }).score < MATCH_SCORE, "remixes link to their original too");
  assert.ok(scorePair({ title: 0.4, author: true, link: true }).score >= MATCH_SCORE);
  assert.ok(scorePair({ title: 0.4, author: false, sameSize: 1 }).score >= MATCH_SCORE);
  assert.ok(scorePair({ title: 0.6, author: false, sameNames: 1 }).score < MATCH_SCORE);
  assert.ok(scorePair({ title: 0.6, author: false, desc: 0.6 }).score >= MATCH_SCORE);
  assert.ok(scorePair({ title: 0.6, author: true, clash: true, desc: 0.3 }).score < MATCH_SCORE, "one designer's series is not one model");
  assert.ok(titlesClash(titleTokens("Headphone Stand Swing"), titleTokens("Headphone Stand Wellraiser")));
  assert.ok(!titlesClash(titleTokens("Articulated Dragon"), titleTokens("Articulated Dragon - no supports")));
  assert.deepEqual(scorePair({ title: 0.95, author: true }).why, ["same title", "same designer name"]);
});

const summary = (site, id, title, author, extra = {}) => ({ site, id, url: `https://${site}.example/${id}`, title, author: { name: author }, stats: {}, ...extra });

function stubSvc(details = {}) {
  const adapter = (id) => ({
    id,
    details: async (mid) => details[`${id}:${mid}`] ?? { ...summary(id, mid, "Unknown", "nobody"), images: [], videos: [] },
    files: async (mid) => details[`${id}:${mid}`]?.files ?? [],
    comments: async (mid) => ({ items: [{ id: `${id}-${mid}-c`, text: `hi from ${id}`, created: id === "printables" ? "2026-01-02" : "2026-01-01" }] }),
    search: async () => ({ items: [] }),
    status: async () => ({ site: id, signedIn: false, note: "" }),
  });
  return new ModelSearch([adapter("printables"), adapter("makerworld"), adapter("thingiverse")]);
}

test("matcher groups the same model across sites, saves it, and keeps merges and splits", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "match-"));
  const m = new Matcher(stubSvc(), dir);
  await m.remember([
    summary("printables", "1", "Articulated Dragon - print in place", "Fred Maker"),
    summary("makerworld", "9", "Articulated dragon (print in place)", "fredmaker"),
    summary("thingiverse", "5", "Phone stand", "someone"),
    summary("printables", "2", "Articulated Dragon - print in place", "Fred Maker"),
  ]);
  const updates = [];
  const groups = await m.match(["printables:1", "makerworld:9", "thingiverse:5", "printables:2"], (g) => updates.push(g), { deep: false, budgetMs: 2000 });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].members.length, 2, "one copy per site when matched automatically");
  assert.deepEqual(groups[0].members.map((x) => x.key), ["printables:1", "makerworld:9"]);
  assert.ok(updates.length >= 1);

  // The person merges the phone stand in, then splits it out again.
  const merged = await m.merge([{ site: "printables", id: "1" }, { site: "thingiverse", id: "5" }]);
  assert.deepEqual(merged.members.map((x) => x.key).sort(), ["makerworld:9", "printables:1", "thingiverse:5"]);
  const rest = await m.split({ site: "thingiverse", id: "5" });
  assert.deepEqual(rest.members.map((x) => x.key).sort(), ["makerworld:9", "printables:1"]);
  await m.split({ site: "makerworld", id: "9" });
  assert.equal(await m.groupOf({ site: "printables", id: "1" }), undefined, "a split stays apart even though the automatic match says otherwise");

  const file = path.join(dir, "matches.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const again = new Matcher(stubSvc(), dir);
  await again.load();
  assert.equal(await again.groupOf({ site: "printables", id: "1" }), undefined);
  assert.ok(JSON.parse(readFileSync(file, "utf8")).apart["makerworld:9|printables:1"]);
});

test("matcher reads both pages for likely pairs: a link or identical file sizes settle it", async () => {
  const detail = (site, id, title, author, description, files) => ({ ...summary(site, id, title, author), description, images: [], videos: [], files });
  const svc = stubSvc({
    "printables:7": detail("printables", "7", "Desk cable clip", "alice", "Clips for desk cables.", [{ id: "a", name: "clip_v2.stl", size: 123456 }]),
    "makerworld:8": detail("makerworld", "8", "Cable clip for desks", "bob_prints", "Also see it on https://www.printables.com/model/7-desk-cable-clip", [{ id: "b", name: "clip.3mf", size: 999999 }]),
    "thingiverse:3": detail("thingiverse", "3", "Desk cable clip holder", "carol", "Something else.", [{ id: "c", name: "clip_v2.stl", size: 123456 }]),
  });
  const m = new Matcher(svc, mkdtempSync(path.join(tmpdir(), "match-")));
  await m.remember(["printables:7", "makerworld:8", "thingiverse:3"].map((k) => {
    const [site, id] = k.split(":");
    return summary(site, id, { "printables:7": "Desk cable clip", "makerworld:8": "Cable clip for desks", "thingiverse:3": "Desk cable clip holder" }[k], { "printables:7": "alice", "makerworld:8": "bob_prints", "thingiverse:3": "carol" }[k]);
  }));
  const groups = await m.match(["printables:7", "makerworld:8", "thingiverse:3"], undefined, { budgetMs: 5000 });
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].members.map((x) => x.key).sort(), ["makerworld:8", "printables:7", "thingiverse:3"]);
  assert.ok(groups[0].why.includes("one page links to the other"));
  assert.ok(groups[0].why.includes("a file has exactly the same size"));
});

test("MCP results show a group once, with the other copies under also_on", () => {
  const results = [summary("printables", "1", "A", "x"), summary("makerworld", "9", "A", "x"), summary("thingiverse", "5", "B", "y")];
  const g = { id: "makerworld:9", why: ["same title"], manual: false, members: [
    { key: "printables:1", site: "printables", id: "1", url: "u1", title: "A" },
    { key: "makerworld:9", site: "makerworld", id: "9", url: "u9", title: "A" },
  ] };
  const out = combineResults(results, [g]);
  assert.deepEqual(out.map((r) => r.id), ["1", "5"]);
  assert.deepEqual(out[0].also_on, [{ site: "makerworld", id: "9", url: "u9", title: "A" }]);
});

test("comments from every copy are merged newest first and marked with their site", async () => {
  const page = await stubSvc().commentsAcross([{ site: "makerworld", id: "9" }, { site: "printables", id: "1" }], { limit: 10 });
  assert.deepEqual(page.items.map((c) => c.site), ["printables", "makerworld"]);
  assert.equal(page.next, undefined);
});

test("web: /api/match streams groups as lines, and merge/split work", async () => {
  const svc = stubSvc();
  const m = new Matcher(svc, mkdtempSync(path.join(tmpdir(), "match-")));
  await m.remember([summary("printables", "1", "Articulated Dragon", "Fred Maker"), summary("makerworld", "9", "Articulated Dragon", "fredmaker"), summary("thingiverse", "5", "Phone stand", "z")]);
  const server = createServer(createWebHandler(svc, {}, { oauth: {} }, { cookieKey: Buffer.alloc(32, 1), secureCookie: false, matcher: m }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body) => fetch(base + p, { method: "POST", headers: { "x-requested-with": "model-search", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const res = await post("/api/match", { keys: ["printables:1", "makerworld:9", "thingiverse:5"] });
    assert.equal(res.headers.get("content-type"), "application/x-ndjson");
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.at(-1).done, true);
    assert.equal(lines[0].groups[0].members.length, 2);
    const merged = await (await post("/api/match/merge", { keys: ["printables:1", "thingiverse:5"] })).json();
    assert.equal(merged.group.members.length, 3);
    const split = await (await post("/api/match/split", { key: "thingiverse:5" })).json();
    assert.equal(split.rest.members.length, 2);
    assert.equal((await post("/api/match/split", { key: "nope" })).status, 400);
    const comments = await (await fetch(`${base}/api/comments?keys=printables:1,makerworld:9`)).json();
    assert.equal(comments.items.length, 2);
  } finally {
    server.close();
  }
});

test("matcher writes overlapping merges one at a time", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "match-"));
  const m = new Matcher(stubSvc(), dir);
  await m.remember([
    summary("printables", "1", "Desk hook", "a"), summary("makerworld", "2", "Desk hook", "a"),
    summary("printables", "3", "Cable clip", "b"), summary("makerworld", "4", "Cable clip", "b"),
  ]);
  await Promise.all([
    m.merge([{ site: "printables", id: "1" }, { site: "makerworld", id: "2" }]),
    m.merge([{ site: "printables", id: "3" }, { site: "makerworld", id: "4" }]),
    m.flush(), m.flush(),
  ]);
  const saved = JSON.parse(readFileSync(path.join(dir, "matches.json"), "utf8"));
  assert.ok(saved.manual["makerworld:2|printables:1"] && saved.manual["makerworld:4|printables:3"]);
});
