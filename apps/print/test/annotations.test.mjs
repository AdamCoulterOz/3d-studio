import assert from "node:assert/strict";
import test from "node:test";
import { Studio } from "../dist/studio.js";

test("every studio tool says whether it is read-only, destructive and reaches outside", () => {
  const tools = new Studio({}).tools();
  assert.ok(tools.length > 0);
  for (const tool of tools) {
    for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      assert.equal(typeof tool.annotations?.[hint], "boolean", `${tool.name} ${hint}`);
    }
  }
});
