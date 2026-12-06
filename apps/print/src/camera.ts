/**
 * One camera picture for the web API.
 *
 * Two engine tools can give one. `remote_camera_snapshot` goes through the Bambu account, so it
 * works while a printer stays in cloud mode; `camera_snapshot` reads the printer over the home
 * network. The route that last worked for a printer is tried first, so a printer that only
 * answers on one route does not pay for the other on every picture.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

export type CameraRoute = "remote" | "lan";

export interface CameraToolResult { isError: boolean; images?: Array<{ data: string; mimeType: string }> }
export type CameraToolCall = (name: string, args: Record<string, unknown>, timeoutMs: number) => Promise<CameraToolResult>;

const isJpeg = (bytes: Buffer | undefined): bytes is Buffer => Boolean(bytes && bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8);

async function remotePicture(call: CameraToolCall, serial: string): Promise<Buffer | undefined> {
  const result = await call("remote_camera_snapshot", { printer: serial }, 45_000);
  const image = result.isError ? undefined : result.images?.find(entry => entry.mimeType === "image/jpeg");
  return image ? Buffer.from(image.data, "base64") : undefined;
}

async function lanPicture(call: CameraToolCall, serial: string): Promise<Buffer | undefined> {
  const file = path.join(os.tmpdir(), `print-camera-${serial}-${randomBytes(4).toString("hex")}.jpg`);
  try {
    const result = await call("camera_snapshot", { printer: serial, save_path: file, timeout_ms: 15_000 }, 30_000);
    return result.isError || !fs.existsSync(file) ? undefined : fs.readFileSync(file);
  } finally { fs.rmSync(file, { force: true }); }
}

/** Reads pictures for any number of printers, remembering which route works for each. */
export class CameraReader {
  private readonly works = new Map<string, CameraRoute>();
  constructor(private readonly call: CameraToolCall) {}

  async picture(serial: string): Promise<Buffer | undefined> {
    const first = this.works.get(serial) ?? "remote";
    for (const route of [first, first === "remote" ? "lan" : "remote"] as CameraRoute[]) {
      const bytes = await (route === "remote" ? remotePicture : lanPicture)(this.call, serial).catch(() => undefined);
      if (isJpeg(bytes)) { this.works.set(serial, route); return bytes; }
    }
    return undefined;
  }
}
