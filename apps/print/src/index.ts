// 3D Studio's Print app: the printer engine (the bambu-printer-mcp fork) with the
// studio's own tools and background work added as one extension.
import { BambuPrinterMCPServer } from "bambu-printer-mcp/dist/index.js";
import { Studio } from "./studio.js";
import { HIDDEN_PROMPTS, HIDDEN_RESOURCES, HIDDEN_TOOLS, PRINT_INSTRUCTIONS } from "./scope.js";

const studio = new Studio(process.env);
const server = new BambuPrinterMCPServer({
  extensions: [studio], hiddenTools: HIDDEN_TOOLS, hiddenPrompts: HIDDEN_PROMPTS, hiddenResources: HIDDEN_RESOURCES, instructions: PRINT_INSTRUCTIONS,
});
studio.attach(server);
process.once("SIGINT", () => { void server.shutdown(130); });
process.once("SIGTERM", () => { void server.shutdown(143); });
server.run().catch(error => {
  console.error("[Print startup]", error instanceof Error ? error.message : "Startup failed");
  void server.shutdown(1);
});
