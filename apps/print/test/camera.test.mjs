import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { CameraReader } from "../dist/camera.js";

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const remoteOk = { isError: false, images: [{ data: jpeg.toString("base64"), mimeType: "image/jpeg" }] };

test("the remote route is tried first and gives the picture for the named printer", async () => {
  const calls = [];
  const reader = new CameraReader(async (name, args) => { calls.push([name, args.printer]); return remoteOk; });
  assert.deepEqual(await reader.picture("A1SERIAL"), jpeg);
  assert.deepEqual(calls, [["remote_camera_snapshot", "A1SERIAL"]]);
});

test("a printer the remote route cannot read falls back to the home network, and that route is remembered", async () => {
  const calls = [];
  const reader = new CameraReader(async (name, args) => {
    calls.push(name);
    if (name === "remote_camera_snapshot") throw new Error("no remote camera");
    fs.writeFileSync(args.save_path, jpeg);
    return { isError: false };
  });
  assert.deepEqual(await reader.picture("S1"), jpeg);
  assert.deepEqual(await reader.picture("S1"), jpeg);
  assert.deepEqual(calls, ["remote_camera_snapshot", "camera_snapshot", "camera_snapshot"]);
});

test("no picture when neither route gives a JPEG, and nothing is left on disk", async () => {
  const saved = [];
  const reader = new CameraReader(async (name, args) => {
    if (name === "remote_camera_snapshot") return { isError: false, images: [{ data: Buffer.from("not a picture").toString("base64"), mimeType: "image/jpeg" }] };
    saved.push(args.save_path); fs.writeFileSync(args.save_path, jpeg);
    return { isError: true };
  });
  assert.equal(await reader.picture("S1"), undefined);
  assert.equal(saved.length, 1);
  assert.equal(fs.existsSync(saved[0]), false);
});
