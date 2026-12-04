// The Saved list: models the person marked to come back to. Kept as one small
// JSON file in the state folder, with enough of each model (title, picture,
// designer, stats) to show the list without asking the sites again.

import { promises as fs } from "node:fs";
import path from "node:path";
import type { ModelSummary, SiteId } from "./types.js";

export interface SavedModel extends ModelSummary {
  savedAt: string;
}

/** Only the card fields, so a full model record can be passed in. */
function card(m: ModelSummary): ModelSummary {
  return {
    site: m.site,
    id: m.id,
    url: m.url,
    title: m.title,
    author: m.author,
    thumbnail: m.thumbnail,
    license: m.license,
    published: m.published,
    stats: m.stats,
    paid: m.paid,
    nsfw: m.nsfw,
  };
}

export class SavedStore {
  private loading?: Promise<SavedModel[]>;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly stateDir: string) {}

  private get file() {
    return path.join(this.stateDir, "saved.json");
  }

  /** Newest first. */
  async list(): Promise<SavedModel[]> {
    // One shared first read, so two requests arriving together can't each start from their own copy.
    this.loading ??= fs.readFile(this.file, "utf8").then(
      (text) => {
        const data = JSON.parse(text);
        return Array.isArray(data) ? (data as SavedModel[]) : [];
      },
      () => [],
    ).catch(() => []);
    return this.loading;
  }

  /** Saves a model, or refreshes its card if it is already saved (keeping when it was first saved). */
  async add(model: ModelSummary): Promise<SavedModel> {
    const items = await this.list();
    const at = items.findIndex((m) => m.site === model.site && m.id === model.id);
    const entry: SavedModel = { ...card(model), savedAt: at >= 0 ? items[at].savedAt : new Date().toISOString() };
    if (at >= 0) items[at] = entry;
    else items.unshift(entry);
    await this.write();
    return entry;
  }

  async remove(site: SiteId, id: string): Promise<boolean> {
    const items = await this.list();
    const at = items.findIndex((m) => m.site === site && m.id === id);
    if (at < 0) return false;
    items.splice(at, 1);
    await this.write();
    return true;
  }

  private async write() {
    const snapshot = JSON.stringify(await this.list());
    this.writing = this.writing.then(async () => {
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.mkdir(this.stateDir, { recursive: true });
      await fs.writeFile(tmp, snapshot, { mode: 0o600 });
      await fs.rename(tmp, this.file);
    });
    await this.writing;
  }
}
