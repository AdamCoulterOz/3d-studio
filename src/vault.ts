// Stores site sign-ins (tokens, refresh tokens, account names) encrypted at
// rest with AES-256-GCM. The key comes from a private file the host provides;
// the encrypted file lives in the state directory. Nothing here is ever
// returned to an MCP client: tools only see "signed in as …".

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { promises as fs, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { SiteId } from "./types.js";

export interface SiteSession {
  /** Bearer / access token the site's API accepts. */
  token: string;
  refreshToken?: string;
  /** ms since epoch, when known. */
  expiresAt?: number;
  account?: string;
  savedAt: number;
  /** Any other site-specific values (never shown to clients). */
  extra?: Record<string, string>;
}

/** A site's sign-in, or the ChatGPT sign-in used for summaries. */
export type VaultKey = SiteId | "chatgpt";
type Data = Partial<Record<VaultKey, SiteSession>> & { _meta?: { version: 1 } };

export function readKeyFile(file: string): Buffer {
  const info = statSync(file);
  if (!info.isFile()) throw new Error(`${file} is not a regular file`);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new Error(`${file} must be readable by its owner only (chmod 600)`);
  }
  return parseKey(readFileSync(file, "utf8"), file);
}

/** A 32-byte key written as 64 hex characters or base64. */
export function parseKey(value: string, from = "The key"): Buffer {
  const text = value.trim();
  const key = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "base64");
  if (key.length !== 32) throw new Error(`${from} must hold a 32-byte key (64 hex chars or base64)`);
  return key;
}

export class Vault {
  private data: Data = {};
  private loaded = false;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly key: Buffer,
  ) {}

  private async load() {
    if (this.loaded) return;
    try {
      const raw = await fs.readFile(this.file);
      if (raw.length < 29) throw new Error("vault file is too short");
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
      this.data = JSON.parse(plain.toString("utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`Could not open the saved sign-ins (${(error as Error).message}). Is the key right?`);
      }
      this.data = {};
    }
    this.loaded = true;
  }

  private async save() {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify({ ...this.data, _meta: { version: 1 } }), "utf8"), cipher.final()]);
    const out = Buffer.concat([iv, cipher.getAuthTag(), body]);
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await fs.writeFile(tmp, out, { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  async get(site: VaultKey): Promise<SiteSession | undefined> {
    await this.load();
    return this.data[site];
  }

  async set(site: VaultKey, session: SiteSession | undefined): Promise<void> {
    await this.load();
    if (session) this.data[site] = session;
    else delete this.data[site];
    this.writing = this.writing.then(() => this.save());
    await this.writing;
  }
}
