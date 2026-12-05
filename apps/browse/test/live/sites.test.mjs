// Small live checks against the real sites (anonymous only). A handful of
// requests per run; not part of `npm test`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MakerWorld } from "../../dist/sites/makerworld.js";
import { Printables } from "../../dist/sites/printables.js";

const noVault = { async get() { return undefined; }, async set() {} };

test("printables: search, details, files, link, comments", async () => {
  const p = new Printables();
  const s = await p.search("gridfinity baseplate", { limit: 3 });
  assert.ok(s.items.length > 0);
  const id = s.items[0].id;
  const d = await p.details(id);
  assert.ok(d.title && d.images.length > 0);
  const files = await p.files(id);
  const file = files.find((f) => f.kind === "model");
  assert.ok(file, "a model file");
  const link = await p.downloadLink(id, file.id);
  assert.match(link.url, /^https:\/\/files\.printables\.com\//);
  const c = await p.comments(id, { limit: 2 });
  assert.ok(Array.isArray(c.items));
});

test("makerworld: search, details, profiles, comments; download needs sign-in", async () => {
  const m = new MakerWorld(noVault);
  const s = await m.search("benchy", { limit: 3 });
  assert.ok(s.items.length > 0);
  const id = s.items[0].id;
  const d = await m.details(id);
  assert.ok(d.title && d.images.length > 0);
  const files = await m.files(id);
  const profile = files.find((f) => f.kind === "profile");
  assert.ok(profile?.needsSignIn);
  await assert.rejects(m.downloadLink(id, profile.id), /sign/i);
  const c = await m.comments(id, { limit: 2 });
  assert.ok(c.items.length > 0);
});
