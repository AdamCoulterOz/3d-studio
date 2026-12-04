// Small helpers for turning site HTML into readable text and finding videos.

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** HTML to plain text that keeps paragraphs, list items and link targets. */
export function htmlToText(html: string): string {
  if (!html) return "";
  let s = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const text = label.replace(/<[^>]+>/g, "").trim();
      return text && text !== href ? `${text} (${href})` : href;
    })
    .replace(/<img\s[^>]*src="([^"]+)"[^>]*>/gi, " [image: $1] ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|h[1-6]|ul|ol|tr|blockquote)>/gi, "\n")
    .replace(/<h[1-6][^>]*>/gi, "\n## ")
    .replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  return s
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const VIDEO_PATTERNS = [
  /https?:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/(?:watch\?v=|embed\/|shorts\/)[\w-]{6,}[^\s"'<)]*/gi,
  /https?:\/\/youtu\.be\/[\w-]{6,}/gi,
  /https?:\/\/(?:player\.)?vimeo\.com\/(?:video\/)?\d+/gi,
  /https?:\/\/[^\s"'<>]+\.(?:mp4|webm|mov)(?:\?[^\s"'<>]*)?/gi,
];

/** Video links found anywhere in a block of HTML or text, de-duplicated. */
export function videoLinks(html: string): string[] {
  const found = new Set<string>();
  for (const pattern of VIDEO_PATTERNS) {
    for (const match of html.matchAll(pattern)) found.add(decodeEntities(match[0]));
  }
  return [...found];
}

/**
 * A smaller copy of a site image, using each CDN's own resize feature, so
 * agents and the web page don't pull 3-5 MB originals. Unknown hosts pass through.
 */
export function previewUrl(url: string, width = 1024): string {
  try {
    const u = new URL(url);
    if (u.hostname.endsWith("bblmw.com") && !u.search) {
      return `${url}?x-oss-process=image/resize,w_${width}/format,webp`;
    }
    if (u.hostname === "media.printables.com" && /\.(jpe?g|png|webp)$/i.test(u.pathname) && !u.pathname.includes("/thumbs/")) {
      const i = u.pathname.lastIndexOf("/");
      const base = u.pathname.slice(i + 1).replace(/\.[^.]+$/, ".webp");
      // Printables only serves a few fixed thumbnail sizes.
      const size = width <= 320 ? "320x240" : width <= 640 ? "640x480" : "1280x960";
      // The folder is named after the original's own ending: /jpg/, /jpeg/ or /png/.
      const kind = u.pathname.slice(u.pathname.lastIndexOf(".") + 1).toLowerCase();
      u.pathname = `${u.pathname.slice(0, i)}/thumbs/inside/${size}/${kind}/${base}`;
      return u.toString();
    }
  } catch {
    // not a URL; fall through
  }
  return url;
}

/** Image type from the first bytes, for CDNs that send application/octet-stream. */
export function sniffImageType(buf: Buffer): string | undefined {
  if (buf.length < 12) return undefined;
  if (buf[0] === 0x89 && buf.toString("ascii", 1, 4) === "PNG") return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (buf.toString("ascii", 0, 3) === "GIF") return "image/gif";
  return undefined;
}
