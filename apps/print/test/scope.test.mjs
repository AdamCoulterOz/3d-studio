// Print offers only printer work: the engine's workspace, design and slicing tools stay off its endpoint.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HIDDEN_PROMPTS, HIDDEN_RESOURCES, HIDDEN_TOOLS, PRINT_INSTRUCTIONS } from "../dist/scope.js";

const engine = pathToFileURL(path.resolve(fileURLToPath(new URL("..", import.meta.url)), "node_modules/bambu-printer-mcp/dist/index.js")).href;
const scope = new URL("../dist/scope.js", import.meta.url).href;

async function connect(t, hide) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "print-scope-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "host.mjs");
  fs.writeFileSync(script, `
import { BambuPrinterMCPServer } from ${JSON.stringify(engine)};
import * as scope from ${JSON.stringify(scope)};
const options = ${hide} ? { hiddenTools: scope.HIDDEN_TOOLS, hiddenPrompts: scope.HIDDEN_PROMPTS, hiddenResources: scope.HIDDEN_RESOURCES, instructions: scope.PRINT_INSTRUCTIONS } : {};
await new BambuPrinterMCPServer(options).run();
`);
  const transport = new StdioClientTransport({ command: process.execPath, args: [script], cwd: dir, stderr: "ignore",
    env: { HOME: dir, PATH: process.env.PATH ?? "", MCP_TRANSPORT: "stdio" } });
  const client = new Client({ name: "print-scope-test", version: "1" }, { capabilities: {} });
  t.after(async () => { await client.close(); await transport.close(); });
  await client.connect(transport);
  return client;
}

test("every hidden name is one the engine really offers", async t => {
  const client = await connect(t, false);
  const tools = new Set((await client.listTools()).tools.map(tool => tool.name));
  for (const name of HIDDEN_TOOLS) assert.ok(tools.has(name), `the engine has no tool ${name}`);
  const prompts = new Set((await client.listPrompts()).prompts.map(prompt => prompt.name));
  for (const name of HIDDEN_PROMPTS) assert.ok(prompts.has(name), `the engine has no prompt ${name}`);
  const resources = new Set((await client.listResources()).resources.map(resource => resource.uri));
  for (const uri of HIDDEN_RESOURCES) assert.ok(resources.has(uri), `the engine has no resource ${uri}`);
});

test("Print's endpoint offers only printer work", async t => {
  const client = await connect(t, true);
  assert.equal(client.getInstructions(), PRINT_INSTRUCTIONS);
  const tools = (await client.listTools()).tools.map(tool => tool.name);
  assert.deepEqual(tools.filter(name => /^(workspace_|cad_|blender_|fusion_|slice_)|_stl$|template/.test(name)), []);
  for (const name of ["get_printer_status", "inspect_print_file", "print_3mf", "camera_snapshot", "list_configured_printers"]) assert.ok(tools.includes(name), name);
  assert.deepEqual((await client.listPrompts()).prompts, []);
  const guide = await client.callTool({ name: "get_agent_guide", arguments: {} });
  assert.ok(!guide.structuredContent.available_topics.some(topic => ["files", "design", "slicing"].includes(topic)));
});
