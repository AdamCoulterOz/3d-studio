#!/usr/bin/env node
// Starts two listeners:
//  - the MCP endpoint (streamable HTTP, stateless), meant to sit behind an
//    OAuth gateway that adds a fixed backend bearer token, and
//  - the personal web page for searching and for site sign-ins.
// Or, with MCP_TRANSPORT=stdio, just the MCP server on stdin/stdout.

import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ChatGPT } from "./chatgpt.js";
import { buildMcpServer } from "./mcp.js";
import { SavedStore } from "./saved.js";
import { Matcher } from "./matcher.js";
import { ModelSearch } from "./service.js";
import { Summarizer } from "./summary.js";
import { MakerWorld } from "./sites/makerworld.js";
import { Printables } from "./sites/printables.js";
import { Thingiverse } from "./sites/thingiverse.js";
import { parseKey, readKeyFile, Vault } from "./vault.js";
import { createWebHandler } from "./web.js";
import { WorkspaceStore } from "@studio/workspace-store";

const env = process.env;

// Under the HomeLab platform (MODEL_SEARCH_PLATFORM_AUTH=1) secrets arrive as
// environment variables and the platform does all sign-in; elsewhere they are
// private files and this app checks the MCP bearer itself.
const platformAuth = env.MODEL_SEARCH_PLATFORM_AUTH === "1";

function secretFile(name: string): string | undefined {
  const file = env[name];
  if (!file) return undefined;
  const value = readFileSync(file, "utf8").trim();
  if (!value) throw new Error(`${name} points at an empty file`);
  return value;
}

const stateDir = env.MODEL_SEARCH_STATE_DIR ?? path.join(process.cwd(), ".state");
// Only needed once, to bring over sign-ins saved by older versions, which
// encrypted them with this key.
const legacyKey = env.MODEL_SEARCH_KEY_FILE
  ? readKeyFile(env.MODEL_SEARCH_KEY_FILE)
  : env.MODEL_SEARCH_KEY
    ? parseKey(env.MODEL_SEARCH_KEY, "MODEL_SEARCH_KEY")
    : undefined;
const vault = await Vault.open(stateDir, legacyKey);

const makerworld = new MakerWorld(vault);
const thingiverse = new Thingiverse(vault, {
  clientId: secretFile("THINGIVERSE_CLIENT_ID_FILE") ?? env.THINGIVERSE_CLIENT_ID,
  clientSecret: secretFile("THINGIVERSE_CLIENT_SECRET_FILE") ?? env.THINGIVERSE_CLIENT_SECRET,
});
const svc = new ModelSearch([new Printables(), makerworld, thingiverse]);

// Summaries use the person's ChatGPT sign-in (or OPENAI_API_KEY as a fallback).
const chatgpt = new ChatGPT(
  vault,
  vault.hostId,
  secretFile("OPENAI_API_KEY_FILE") ?? env.OPENAI_API_KEY,
);
const matcher = new Matcher(svc, stateDir);
svc.onResults = (items) => void matcher.remember(items).catch((e) => console.error(`[match] ${(e as Error).message}`));
const summarizer = new Summarizer(svc, chatgpt, stateDir, env.MODEL_SEARCH_SUMMARY_MODEL);

// Where people go to sign in to the model sites (3D Studio's Sign-ins screen), and this API's own address.
const webUrl = env.MODEL_SEARCH_WEB_URL ?? env.PUBLIC_URL;
const apiUrl = env.MODEL_SEARCH_API_URL ?? env.PUBLIC_URL ?? webUrl;
// 3D Studio's shared workspaces (docs/contracts/workspaces.md), when mounted. Files we
// write there must stay readable and writable by the other apps in the share's group.
const workspaces = env.BROWSE_WORKSPACE_ROOT ? new WorkspaceStore(path.resolve(env.BROWSE_WORKSPACE_ROOT), "browse") : undefined;
if (workspaces) process.umask(0o007);
const maxWorkspaceFileBytes = Number(env.BROWSE_MAX_WORKSPACE_FILE_BYTES ?? 2 * 1024 ** 3);
const mcpOptions = {
  workspaces,
  maxWorkspaceFileBytes,
  webUrl,
  maxInlineBytes: Number(env.MODEL_SEARCH_MAX_INLINE_BYTES ?? 25 * 1024 * 1024),
  maxImageBytes: Number(env.MODEL_SEARCH_MAX_IMAGE_BYTES ?? 4 * 1024 * 1024),
  summarizer,
  chatgpt,
  matcher,
};

if (env.MCP_TRANSPORT === "stdio") {
  const server = buildMcpServer(svc, mcpOptions);
  await server.connect(new StdioServerTransport());
  console.error("model-search MCP running on stdio");
} else {
  // ---- MCP over HTTP ----
  const mcpHost = env.MCP_HTTP_HOST ?? (platformAuth ? "0.0.0.0" : "127.0.0.1");
  const mcpPort = Number(env.MCP_HTTP_PORT ?? env.MCP_PORT ?? 3000);
  const mcpPath = env.MCP_HTTP_PATH ?? "/mcp";
  const bearer = secretFile("MCP_BEARER_FILE");
  if (!bearer && !platformAuth && mcpHost !== "127.0.0.1" && mcpHost !== "::1") {
    console.error("MCP_BEARER_FILE is required when MCP_HTTP_HOST is not loopback.");
    process.exit(64);
  }
  const bearerHash = bearer ? createHash("sha256").update(bearer).digest() : undefined;

  const mcpHttp = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://local");
    } catch {
      // Node accepts some request targets (such as "//[") that URL rejects.
      res.writeHead(400).end("Bad request");
      return;
    }
    if (url.pathname === "/healthz") {
      res.writeHead(200).end("ok");
      return;
    }
    if (url.pathname !== mcpPath) {
      res.writeHead(404).end("Not found");
      return;
    }
    if (platformAuth && !req.headers["x-auth-user"]) {
      res.writeHead(401).end("Unauthorized");
      return;
    }
    if (bearerHash) {
      const given = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
      if (!timingSafeEqual(createHash("sha256").update(given).digest(), bearerHash)) {
        res.writeHead(401, { "www-authenticate": "Bearer" }).end("Unauthorized");
        return;
      }
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end("Method not allowed");
      return;
    }
    const server = buildMcpServer(svc, mcpOptions);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      console.error("[mcp]", error);
      if (!res.headersSent) res.writeHead(500).end("Internal error");
    }
  });
  mcpHttp.listen(mcpPort, mcpHost, () => console.error(`model-search MCP on http://${mcpHost}:${mcpPort}${mcpPath}`));

  // ---- web API ----
  const webPort = Number(env.WEB_PORT ?? 3001);
  if (webPort > 0) {
    const webHost = env.WEB_HOST ?? (platformAuth ? "0.0.0.0" : "127.0.0.1");
    const handler = createWebHandler(svc, makerworld, thingiverse, {
      cookieKey: vault.cookieKey,
      publicUrl: apiUrl,
      secureCookie: env.WEB_SECURE_COOKIE === "1",
      ai: { chatgpt, summarizer },
      saved: new SavedStore(stateDir),
      matcher,
      workspaces,
      maxWorkspaceFileBytes,
    });
    createServer(handler).listen(webPort, webHost, () => console.error(`model-search web API on http://${webHost}:${webPort}/`));
  }

  const stop = () => void matcher.flush().finally(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
