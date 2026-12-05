/**
 * Plates from a 3D Studio workspace (docs/contracts/workspaces.md, "Handing a file to Print").
 * Print never prints a file in place: it copies the file into its own storage, checks the
 * copy's SHA-256 against the newest log line for that path, and works only on that copy.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants as C } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { WorkspaceError, WorkspaceStore, safeFileName } from "@studio/workspace-store";

export class StudioFileError extends Error {}

export interface StudioCopy {
  studio_workspace: string;
  studio_path: string;
  file_path: string;
  filename: string;
  sha256: string;
  size_bytes: number;
}

const DAY = 24 * 3600 * 1000;

export class StudioFiles {
  constructor(
    private readonly store: WorkspaceStore,
    /** Print's own folder for the copies, inside /data. */
    private readonly copies: string,
    private readonly maxBytes = 128 * 1024 * 1024,
    private readonly keepMs = 14 * DAY,
  ) {}

  /** Copies one workspace file into Print's storage after checking it against the workspace log. */
  async take(workspace: unknown, rel: unknown): Promise<StudioCopy> {
    if (typeof workspace !== "string" || typeof rel !== "string") throw new StudioFileError("Give studio_workspace (the 3D Studio workspace ID) and studio_path (like slice/bracket.gcode.3mf).");
    try {
      const abs = await this.store.resolve(workspace, rel);
      const latest = (await this.store.log(workspace)).filter(entry => entry.path === rel).pop();
      if (!latest || latest.action === "remove" || typeof latest.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(latest.sha256)) {
        throw new StudioFileError(`${rel} has no SHA-256 in workspace ${workspace}'s log, so Print cannot check its copy. Hand the plate over from Slice (workspace_export_print_plates with studio_workspace).`);
      }
      await fs.mkdir(this.copies, { recursive: true, mode: 0o700 });
      await this.prune();
      const filename = safeFileName(path.posix.basename(rel));
      const tmp = path.join(this.copies, `.incoming-${randomBytes(8).toString("hex")}`);
      const hash = createHash("sha256");
      let size = 0;
      const source = await fs.open(abs, C.O_RDONLY | C.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw new StudioFileError(`There is no file ${rel} in workspace ${workspace}.`);
        if (error.code === "ELOOP") throw new StudioFileError(`${rel} is a link, so Print will not read it.`);
        throw error;
      });
      try {
        const st = await source.stat();
        if (!st.isFile()) throw new StudioFileError(`${rel} is not a file.`);
        if (st.size > this.maxBytes) throw new StudioFileError(`${rel} is larger than Print takes (${this.maxBytes} bytes).`);
        const out = await fs.open(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
        try {
          const buffer = Buffer.alloc(1024 * 1024);
          for (;;) {
            const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
            if (!bytesRead) break;
            size += bytesRead;
            if (size > this.maxBytes) throw new StudioFileError(`${rel} is larger than Print takes (${this.maxBytes} bytes).`);
            hash.update(buffer.subarray(0, bytesRead));
            await out.write(buffer.subarray(0, bytesRead));
          }
          await out.sync();
        } finally { await out.close(); }
      } catch (error) {
        await fs.rm(tmp, { force: true });
        throw error;
      } finally { await source.close(); }
      const sha256 = hash.digest("hex");
      if (sha256 !== latest.sha256 || (typeof latest.size === "number" && latest.size !== size)) {
        await fs.rm(tmp, { force: true });
        throw new StudioFileError(`${rel} does not match what workspace ${workspace}'s log recorded for it (SHA-256 or size), so it was not taken. Export the plate again from Slice.`);
      }
      const dir = path.join(this.copies, sha256);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const target = path.join(dir, filename);
      await fs.rename(tmp, target);
      const now = new Date();
      await fs.utimes(dir, now, now);
      return { studio_workspace: workspace, studio_path: rel, file_path: target, filename, sha256, size_bytes: size };
    } catch (error) {
      if (error instanceof WorkspaceError) throw new StudioFileError(error.message);
      throw error;
    }
  }

  /** Removes copies not taken again for a while; a queued job keeps its own copy elsewhere. */
  private async prune(): Promise<void> {
    const cutoff = Date.now() - this.keepMs;
    for (const entry of await fs.readdir(this.copies, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(this.copies, entry.name);
      const st = await fs.lstat(full).catch(() => undefined);
      if (st && st.mtimeMs < cutoff) await fs.rm(full, { recursive: true, force: true });
    }
  }
}

export const studioFileTools: Tool[] = [{
  name: "studio_take_file",
  description: "Copy a sliced plate (or any file) from a 3D Studio workspace into Print's own storage, checked against the SHA-256 the workspace log recorded for it. Returns file_path for inspect_print_file and print_3mf. queue_add can take studio_workspace and studio_path directly instead. Reads only; never prints.",
  inputSchema: { type: "object", additionalProperties: false, required: ["studio_workspace", "studio_path"], properties: {
    studio_workspace: { type: "string", maxLength: 48, description: "The 3D Studio workspace ID, from the Workspace app (like bracket-7k2p)." },
    studio_path: { type: "string", maxLength: 300, description: "The file's path in that workspace, like slice/bracket-plate-1.gcode.3mf." },
  } },
}];
