// Keeps site sign-ins (tokens, refresh tokens, account names) in one JSON file
// in the state directory, readable by the service user only (chmod 600, in a
// chmod 700 folder). Nothing here is ever returned to an MCP client: tools only
// see "signed in as …".
//
// Older versions encrypted the file (sessions.enc) with a key the host gave
// the app. If that file is still there and the old key is set, it is read once
// and turned into the plain file; the old file is kept, renamed, as a backup.

import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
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
interface Meta {
  version: 2;
  /** Stable id for this server, sent to ChatGPT as ext_agent_host_id. */
  hostId: string;
  /** Signs short-lived web cookies (hex). */
  cookieKey: string;
}
type Data = Partial<Record<VaultKey, SiteSession>> & { _meta?: Meta };

export const SESSIONS_FILE = "sessions.json";
const LEGACY_FILE = "sessions.enc";

/** Reads a legacy key file; it must be readable by its owner only. */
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

/** The host id older versions derived from their key, kept so ChatGPT sees the same server. */
export function legacyHostId(key: Buffer): string {
  const b = createHash("sha256").update(key).update("chatgpt-host").digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function decryptLegacy(raw: Buffer, key: Buffer): Data {
  if (raw.length < 29) throw new Error("the old sign-in file is too short");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
  return JSON.parse(plain.toString("utf8"));
}

export class Vault {
  private data: Data = {};
  private writing: Promise<void> = Promise.resolve();

  private constructor(private readonly file: string) {}

  /**
   * Opens (or creates) the sign-in file in `stateDir`. `legacyKey` is only
   * used to bring over an old encrypted sessions.enc.
   */
  static async open(stateDir: string, legacyKey?: Buffer): Promise<Vault> {
    const v = new Vault(path.join(stateDir, SESSIONS_FILE));
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    let data: Data | undefined;
    try {
      data = JSON.parse(await fs.readFile(v.file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`Could not read the saved sign-ins in ${v.file}: ${(error as Error).message}`);
      }
    }
    if (!data) {
      const legacy = path.join(stateDir, LEGACY_FILE);
      const raw = await fs.readFile(legacy).catch(() => undefined);
      if (raw && legacyKey) {
        data = decryptLegacy(raw, legacyKey);
        data._meta = { version: 2, hostId: legacyHostId(legacyKey), cookieKey: randomBytes(32).toString("hex") };
        v.data = data;
        await v.save();
        await fs.rename(legacy, `${legacy}.migrated`);
        console.error(`Moved saved sign-ins from ${LEGACY_FILE} to ${SESSIONS_FILE}; the old file is kept as ${LEGACY_FILE}.migrated.`);
      } else if (raw) {
        console.error(`${LEGACY_FILE} is here but no old key was given, so it was left alone. Starting with no sign-ins.`);
      }
    }
    v.data = data ?? {};
    if (!v.data._meta?.hostId || !v.data._meta.cookieKey) {
      v.data._meta = {
        version: 2,
        hostId: v.data._meta?.hostId ?? `urn:uuid:${randomUUID()}`,
        cookieKey: v.data._meta?.cookieKey ?? randomBytes(32).toString("hex"),
      };
      await v.save();
    }
    return v;
  }

  get hostId(): string {
    return this.data._meta!.hostId;
  }

  get cookieKey(): Buffer {
    return Buffer.from(this.data._meta!.cookieKey, "hex");
  }

  private async save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, this.file);
  }

  async get(site: VaultKey): Promise<SiteSession | undefined> {
    return this.data[site];
  }

  async set(site: VaultKey, session: SiteSession | undefined): Promise<void> {
    if (session) this.data[site] = session;
    else delete this.data[site];
    this.writing = this.writing.then(() => this.save());
    await this.writing;
  }
}
