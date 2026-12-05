// "Sign in with ChatGPT": lets this service use the person's ChatGPT plan for
// model summaries. It follows OpenAI's documented open-source flow
// (developers.openai.com/siwc): a public OAuth client with PKCE, registered on
// first use through `dynamic_agent_client`, and a loopback redirect on
// 127.0.0.1.
//
// This service runs on a server, so the loopback redirect can't reach it. The
// web page opens the sign-in in the person's browser; after they approve,
// the browser tries to open http://127.0.0.1:1455/auth/callback?code=… and
// fails. The person pastes that address back into the page, and the server
// finishes the exchange with the PKCE verifier it kept. The tokens never touch
// the browser after that: they live in the private sign-in file, and the server
// refreshes them itself.
//
// As a fallback, OPENAI_API_KEY (an ordinary API key) works without any
// sign-in.

import { createHash, randomBytes } from "node:crypto";
import { send } from "./http.js";
import type { Vault } from "./vault.js";

const AUTH = "https://auth.openai.com/api/accounts";
const RESOURCE = "https://api.openai.com/v1";
export const OPENAI_API = "https://api.openai.com/v1";
const REDIRECT = "http://127.0.0.1:1455/auth/callback";
const SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const PENDING_MS = 15 * 60_000;

export class AiError extends Error {
  constructor(
    message: string,
    readonly code: "not_signed_in" | "sign_in_failed" | "usage_limit" | "upstream" = "upstream",
  ) {
    super(message);
  }
}

interface Pending {
  verifier: string;
  nonce: string;
  clientId: string;
  until: number;
}

function b64url(buf: Buffer) {
  return buf.toString("base64url");
}

function decodeJwt(token?: string): Record<string, any> {
  try {
    return token ? JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")) : {};
  } catch {
    return {};
  }
}

async function form(url: string, body: Record<string, string>): Promise<any> {
  const res = await send(new URL(url), {
    method: "POST",
    headers: { accept: "application/json", "user-agent": "model-search-mcp/0.1" },
    body: new URLSearchParams(body),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let data: any = {};
  try {
    data = JSON.parse(text);
  } catch {
    // keep the text for the message
  }
  if (!res.ok) {
    const why = data.error_description || data.error || text.slice(0, 200) || res.statusText;
    throw new AiError(`ChatGPT sign-in answered ${res.status}: ${why}`, "sign_in_failed");
  }
  return data;
}

export class ChatGPT {
  private pending = new Map<string, Pending>();
  private refreshing?: Promise<string>;

  constructor(
    private readonly vault: Vault,
    /** Stable id for this server, sent as ext_agent_host_id. */
    private readonly hostId: string,
    private readonly apiKey?: string,
    readonly appName = "Model Search",
  ) {}

  /** Start a sign-in: the URL to open in the person's browser. */
  async startSignIn(): Promise<string> {
    const now = Date.now();
    for (const [k, p] of this.pending) if (p.until < now) this.pending.delete(k);
    const saved = await this.vault.get("chatgpt");
    const clientId = saved?.extra?.clientId ?? "dynamic_agent_client";
    const verifier = b64url(randomBytes(32));
    const state = b64url(randomBytes(16));
    const nonce = b64url(randomBytes(16));
    this.pending.set(state, { verifier, nonce, clientId, until: now + PENDING_MS });
    const p = new URLSearchParams({
      client_id: clientId,
      ext_agent_host_id: this.hostId,
      response_type: "code",
      redirect_uri: REDIRECT,
      scope: SCOPE,
      resource: RESOURCE,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    });
    if (clientId === "dynamic_agent_client") p.set("agent_name_hint", this.appName);
    else if (saved?.account) p.set("login_hint", saved.account);
    return `${AUTH}/authorize?${p}`;
  }

  /** Finish a sign-in from the 127.0.0.1 address the browser was sent to. */
  async finishSignIn(pasted: string): Promise<string> {
    let url: URL;
    try {
      url = new URL(pasted.trim());
    } catch {
      throw new AiError("That isn't an address. Paste the whole http://127.0.0.1:1455/auth/callback?… address.", "sign_in_failed");
    }
    const q = url.searchParams;
    if (q.get("error")) throw new AiError(`ChatGPT sign-in was not completed: ${q.get("error_description") || q.get("error")}`, "sign_in_failed");
    const state = q.get("state") ?? "";
    const code = q.get("code");
    const pend = this.pending.get(state);
    if (!pend || pend.until < Date.now()) throw new AiError("This sign-in has expired or did not start here. Press Sign in with ChatGPT again.", "sign_in_failed");
    if (!code) throw new AiError("The address has no sign-in code in it.", "sign_in_failed");
    this.pending.delete(state);
    // First registration hands back the client id issued for this service.
    const clientId = q.get("client_id") && pend.clientId === "dynamic_agent_client" ? q.get("client_id")! : pend.clientId;
    if (clientId === "dynamic_agent_client") throw new AiError("ChatGPT did not issue a client id for this service.", "sign_in_failed");
    const tok = await form(`${AUTH}/oauth/token`, {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: pend.verifier,
      redirect_uri: REDIRECT,
      resource: RESOURCE,
    });
    const claims = decodeJwt(tok.id_token);
    if (claims.nonce && claims.nonce !== pend.nonce) throw new AiError("ChatGPT sign-in failed a safety check (nonce).", "sign_in_failed");
    if (!tok.access_token || !tok.refresh_token) throw new AiError("ChatGPT sign-in returned no tokens.", "sign_in_failed");
    const account = claims.email || claims.name || "ChatGPT account";
    await this.vault.set("chatgpt", {
      token: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: Date.now() + Number(tok.expires_in ?? 3600) * 1000,
      account,
      savedAt: Date.now(),
      extra: { clientId, ...(tok.id_token ? { idToken: tok.id_token } : {}) },
    });
    return account;
  }

  /** A bearer for api.openai.com: the ChatGPT token (refreshed when due) or the API key. */
  async bearer(): Promise<{ token: string; via: "chatgpt" | "api_key" }> {
    const s = await this.vault.get("chatgpt");
    if (s) {
      if (!s.expiresAt || s.expiresAt - Date.now() > 120_000) return { token: s.token, via: "chatgpt" };
      // One refresh at a time: the refresh token rotates.
      this.refreshing ??= this.refresh().finally(() => (this.refreshing = undefined));
      return { token: await this.refreshing, via: "chatgpt" };
    }
    if (this.apiKey) return { token: this.apiKey, via: "api_key" };
    throw new AiError("Summaries need a ChatGPT sign-in. Sign in with ChatGPT on 3D Studio's Sign-ins screen.", "not_signed_in");
  }

  private async refresh(): Promise<string> {
    const s = await this.vault.get("chatgpt");
    if (!s?.refreshToken || !s.extra?.clientId) throw new AiError("The ChatGPT sign-in can't be renewed. Sign in again on the web page.", "not_signed_in");
    let tok: any;
    try {
      tok = await form(`${AUTH}/oauth/token`, {
        grant_type: "refresh_token",
        client_id: s.extra.clientId,
        refresh_token: s.refreshToken,
        resource: RESOURCE,
      });
    } catch (error) {
      throw new AiError(`${(error as Error).message}. Sign in with ChatGPT again on the web page.`, "not_signed_in");
    }
    await this.vault.set("chatgpt", {
      ...s,
      token: tok.access_token,
      refreshToken: tok.refresh_token ?? s.refreshToken,
      expiresAt: Date.now() + Number(tok.expires_in ?? 3600) * 1000,
      savedAt: Date.now(),
    });
    return tok.access_token;
  }

  async signOut(): Promise<void> {
    const s = await this.vault.get("chatgpt");
    await this.vault.set("chatgpt", undefined);
    if (!s?.refreshToken || !s.extra?.clientId) return;
    try {
      const conf = await (await send(new URL("https://auth.openai.com/.well-known/openid-configuration"), {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "follow",
        signal: AbortSignal.timeout(10_000),
      })).json() as { revocation_endpoint?: string };
      if (conf.revocation_endpoint) {
        await form(conf.revocation_endpoint, { token: s.refreshToken, token_type_hint: "refresh_token", client_id: s.extra.clientId });
      }
    } catch {
      // The local copy is already gone; a failed revoke only leaves the
      // session to expire on its own.
    }
  }

  async status() {
    const s = await this.vault.get("chatgpt");
    return {
      signedIn: Boolean(s),
      account: s?.account,
      apiKeyFallback: Boolean(this.apiKey),
      redirectUri: REDIRECT,
    };
  }
}
