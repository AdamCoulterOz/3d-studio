// Saves a model's files straight into a 3D Studio workspace's sources/ folder
// (docs/contracts/workspaces.md), so no file passes through the agent or the browser.

import type { ModelSearch } from "./service.js";
import type { ModelFile, SiteId } from "./types.js";
import { safeFileName, type WorkspaceStore } from "@studio/workspace-store";

export interface AddRequest {
  site: SiteId;
  id: string;
  workspace: string;
  /** Files to add; when empty, every model and print-profile file (or the pack when there is nothing else). */
  fileIds?: string[];
}

export interface AddResult {
  workspace: string;
  model: { site: SiteId; id: string; title?: string; url?: string; license?: string };
  added: { file_id: string; name: string; path: string; size: number; sha256: string }[];
  /** Files whose exact bytes were already in sources/: nothing new was written, path is the copy already there. */
  already: { file_id: string; name: string; path: string; size: number; sha256: string }[];
  skipped: { file_id: string; name: string; reason: string }[];
}

export const MAX_FILES = 25;

/** The files to add when none are named: models and print profiles, else the whole-model pack. */
export function defaultFiles(files: ModelFile[]): ModelFile[] {
  const ok = files.filter((f) => !f.unavailable);
  const main = ok.filter((f) => f.kind === "model" || f.kind === "profile");
  return main.length ? main : ok.filter((f) => f.kind === "pack");
}

export async function addToWorkspace(svc: ModelSearch, store: WorkspaceStore, req: AddRequest, maxBytes: number): Promise<AddResult> {
  const ws = await store.get(req.workspace); // refuses a missing or invalid workspace before any download
  const [files, detail] = await Promise.all([svc.site(req.site).files(req.id), svc.site(req.site).details(req.id).catch(() => undefined)]);
  let chosen: ModelFile[];
  if (req.fileIds?.length) {
    const byId = new Map(files.map((f) => [f.id, f]));
    const missing = req.fileIds.filter((f) => !byId.has(f));
    if (missing.length) throw new Error(`No file ${missing.join(", ")} on this model; list_model_files gives the file_ids.`);
    chosen = [...new Set(req.fileIds)].map((f) => byId.get(f)!);
  } else {
    chosen = defaultFiles(files);
  }
  if (!chosen.length) throw new Error("This model lists no files to add.");
  if (chosen.length > MAX_FILES) throw new Error(`That is ${chosen.length} files; add at most ${MAX_FILES} at a time by naming file_ids.`);

  const model = { site: req.site, id: req.id, title: detail?.title, url: detail?.url, license: detail?.license };
  const result: AddResult = { workspace: ws.id, model, added: [], already: [], skipped: [] };
  for (const f of chosen) {
    try {
      const opened = await svc.openFile(req.site, req.id, f.id, maxBytes);
      if (opened.size && opened.size > maxBytes) {
        await opened.cancel();
        result.skipped.push({ file_id: f.id, name: f.name, reason: `larger than ${maxBytes} bytes` });
        continue;
      }
      const name = safeFileName(opened.link.name || f.name);
      const saved = await store.addFile(ws.id, "sources", name, opened.bytes, {
        maxBytes,
        source: { site: req.site, model_id: req.id, file_id: f.id, title: model.title, url: model.url, license: model.license },
      });
      const { existing, ...where } = saved;
      (existing ? result.already : result.added).push({ file_id: f.id, name, ...where });
    } catch (e) {
      result.skipped.push({ file_id: f.id, name: f.name, reason: (e as Error).message });
    }
  }
  return result;
}
