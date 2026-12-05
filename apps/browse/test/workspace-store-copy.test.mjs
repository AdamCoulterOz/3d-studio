import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

// Browse carries a copy of the Workspace app's store. In the 3d-studio repo, check it has not drifted.
const original = new URL("../../workspace/src/store.ts", import.meta.url);
test("workspace store copy matches apps/workspace", { skip: !existsSync(original) && "not in the 3d-studio repo" }, () => {
  const copy = readFileSync(new URL("../src/workspace-store.ts", import.meta.url), "utf8").split("\n").slice(2).join("\n");
  assert.equal(copy, readFileSync(original, "utf8"));
});
