// Shared shapes every site adapter returns, so the MCP tools and the web page
// can treat Printables, MakerWorld and Thingiverse the same way.

export type SiteId = "printables" | "makerworld" | "thingiverse";
export const SITES: SiteId[] = ["printables", "makerworld", "thingiverse"];

export interface Person {
  name: string;
  url?: string;
  avatar?: string;
}

export interface ModelSummary {
  site: SiteId;
  id: string;
  url: string;
  title: string;
  author?: Person;
  thumbnail?: string;
  license?: string;
  published?: string;
  stats: {
    likes?: number;
    downloads?: number;
    makes?: number;
    comments?: number;
    collections?: number;
  };
  /** True when the model is sold or locked behind a membership. */
  paid?: boolean;
  nsfw?: boolean;
}

export interface Media {
  url: string;
  /** Smaller copy for quick viewing, when the site can resize. */
  preview?: string;
  kind: "image" | "video";
  caption?: string;
  /** For videos hosted elsewhere (YouTube etc.) this is the page to open. */
  embed?: boolean;
}

export interface ModelFile {
  /** Opaque id to pass back to get_download_link / download_file. */
  id: string;
  name: string;
  /** model = mesh/CAD file, profile = sliced/print-ready project, pack = zip of everything. */
  kind: "model" | "profile" | "gcode" | "pack" | "other";
  format?: string;
  size?: number;
  note?: string;
  /** True when a sign-in on the site is needed to download this file. */
  needsSignIn?: boolean;
  /** Set when the file is listed but can't be downloaded, saying why. */
  unavailable?: string;
  details?: Record<string, unknown>;
}

export interface ModelDetail extends ModelSummary {
  description?: string;
  tags?: string[];
  category?: string;
  images: Media[];
  videos: Media[];
  remixOf?: { title?: string; url: string }[];
  printSettings?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

export interface Comment {
  id: string;
  /** Which copy of a matched model the comment is on, in merged lists. */
  site?: SiteId;
  modelId?: string;
  author?: Person;
  text: string;
  created?: string;
  likes?: number;
  rating?: number;
  images?: string[];
  replyCount?: number;
  replies?: Comment[];
}

export interface Page<T> {
  items: T[];
  total?: number;
  /** Pass back as `cursor` to get the next page; absent when there is no more. */
  next?: string;
}

export interface DownloadLink {
  url: string;
  name: string;
  /** Seconds the link stays valid, when the site says. */
  expiresIn?: number;
  headers?: Record<string, string>;
  /** When set, url is a zip and the file is this entry inside it. */
  zipEntry?: string;
}

export type SortOrder = "relevance" | "popular" | "newest" | "downloads";

export interface SearchOptions {
  limit: number;
  cursor?: string;
  sort?: SortOrder;
  freeOnly?: boolean;
}

export interface SiteStatus {
  site: SiteId;
  signedIn: boolean;
  account?: string;
  /** Plain words on what works without/with a sign-in. */
  note: string;
  lastError?: string;
}

export interface SiteAdapter {
  readonly id: SiteId;
  readonly label: string;
  search(query: string, opts: SearchOptions): Promise<Page<ModelSummary>>;
  details(id: string): Promise<ModelDetail>;
  files(id: string): Promise<ModelFile[]>;
  downloadLink(modelId: string, fileId: string): Promise<DownloadLink>;
  comments(id: string, opts: { limit: number; cursor?: string }): Promise<Page<Comment>>;
  status(): Promise<SiteStatus>;
}

export class SiteError extends Error {
  constructor(
    readonly site: SiteId,
    message: string,
    readonly code: "needs_sign_in" | "blocked" | "not_found" | "rate_limited" | "upstream" | "bad_request" = "upstream",
  ) {
    super(message);
  }
}

/** The most copies of one model that are grouped, summarised or merged together. */
export const MAX_COPIES = 16;
