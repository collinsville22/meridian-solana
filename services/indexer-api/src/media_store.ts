import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve, sep } from "node:path";

export type AllowedMediaMime = "image/webp" | "image/png" | "image/jpeg";
export type AllowedMediaExt = "webp" | "png" | "jpg";

export const MEDIA_MAX_UPLOAD_BYTES = 262_144; // 256 KB
export const MEDIA_MAX_JSON_BODY_BYTES = 368_640; // 360 KB
export const MEDIA_MAX_IMPORT_BYTES = 524_288; // 512 KB
export const MEDIA_MAX_DISK_FILES = Number(process.env.MERIDIAN_MEDIA_MAX_FILES ?? 50_000);
export const MEDIA_MAX_DISK_BYTES = Number(
  process.env.MERIDIAN_MEDIA_MAX_BYTES ?? 2_147_483_648 // 2 GiB default (configurable via env)
);
export const MEDIA_WRITE_LIMIT_MAX = 15;
export const MEDIA_WRITE_LIMIT_WINDOW_MS = 10 * 60 * 1_000; // 10 min
export const MEDIA_SEARCH_LIMIT_MAX = 30;
export const MEDIA_SEARCH_LIMIT_WINDOW_MS = 60 * 1_000; // 1 min
export const MEDIA_MAX_RATE_LIMIT_IPS = 4_096;
export const MEDIA_SEARCH_CACHE_TTL_MS = 5 * 60 * 1_000; // 5 min
export const MEDIA_SEARCH_CACHE_MAX_ENTRIES = 256;
export const MEDIA_MAX_PNG_DIM = 4_096;
export const MEDIA_MAX_ATTRIBUTION_LEN = 180;
export const WIKIMEDIA_USER_AGENT =
  "MeridianTerminal/7.4 (https://github.com/meridian-solana; media-search)";

export const MEDIA_FILENAME_REGEX = /^([0-9a-f]{64})\.(webp|png|jpg)$/;
export const MEDIA_ROUTE_FILE_REGEX = /^\/(?:api|v1)\/markets\/media\/([0-9a-f]{64}\.(?:webp|png|jpg))$/;
export const WIKIMEDIA_LICENSE_REGEX =
  /^(?:CC0(?:\s+1\.0)?|CC[- ]BY(?:[- ]SA)?(?:\s+[1-4]\.[0-9])?|Public\s+domain|PD(?:-[A-Za-z0-9-]+)?)$/i;

const EXT_TO_MIME: Readonly<Record<AllowedMediaExt, AllowedMediaMime>> = {
  webp: "image/webp",
  png: "image/png",
  jpg: "image/jpeg",
};

const VALID_JPEG_SOF_APP_MARKERS = new Set<number>([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xdb,
  0xe0, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7,
  0xe8, 0xe9, 0xea, 0xeb, 0xec, 0xed, 0xee, 0xef,
]);

export interface SniffedImageInfo {
  ok: true;
  mimeType: AllowedMediaMime;
  ext: AllowedMediaExt;
  width?: number;
  height?: number;
}

export interface SniffImageError {
  ok: false;
  error: string;
}

/**
 * Fort-Knox magic-byte image sniffer. Ignores client Content-Type & filename completely.
 * Strictly accepts ONLY PNG (with IHDR dims 1..4096), JPEG (FF D8 FF + valid marker),
 * and WebP (RIFF + WEBP + VP8 /VP8L/VP8X). Strictly rejects SVG, HTML, XML, GIF, BMP, ICO, PDF,
 * and any `<`-prefixed payload.
 */
export function sniffImageBytes(bytes: Uint8Array): SniffedImageInfo | SniffImageError {
  if (!bytes || bytes.byteLength < 12) {
    return { ok: false, error: "Payload too small to be a valid PNG, JPEG, or WebP image" };
  }

  // Reject any `<`-prefixed markup (SVG, HTML, XML, XHTML), including optional UTF-8 BOM & leading whitespace
  let scanIdx = 0;
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    scanIdx = 3;
  }
  const scanLimit = Math.min(bytes.byteLength, 64);
  while (scanIdx < scanLimit) {
    const b = bytes[scanIdx]!;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
      scanIdx += 1;
      continue;
    }
    if (b === 0x3c) {
      return { ok: false, error: "Markup/SVG/HTML payloads are strictly rejected" };
    }
    break;
  }

  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR (len 13) + dims 1..4096
  if (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ihdrLen = view.getUint32(8, false);
    const isIhdr =
      bytes[12] === 0x49 && // I
      bytes[13] === 0x48 && // H
      bytes[14] === 0x44 && // D
      bytes[15] === 0x52; // R
    if (!isIhdr || ihdrLen !== 13) {
      return { ok: false, error: "Malformed PNG: missing valid IHDR chunk" };
    }
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width < 1 || width > MEDIA_MAX_PNG_DIM || height < 1 || height > MEDIA_MAX_PNG_DIM) {
      return {
        ok: false,
        error: `PNG dimensions out of allowed range 1..${MEDIA_MAX_PNG_DIM} (got ${width}x${height})`,
      };
    }
    return { ok: true, mimeType: "image/png", ext: "png", width, height };
  }

  // 2. JPEG: FF D8 FF + valid marker (E0..EF | DB | C0..C4)
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const marker = bytes[3]!;
    if (!VALID_JPEG_SOF_APP_MARKERS.has(marker)) {
      return { ok: false, error: `Invalid JPEG marker 0x${marker.toString(16)}` };
    }
    return { ok: true, mimeType: "image/jpeg", ext: "jpg" };
  }

  // 3. WebP: RIFF (0..3) + WEBP (8..11) + chunk VP8 /VP8L/VP8X (12..15)
  if (
    bytes.byteLength >= 16 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    const isVp8Prefix = bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38; // VP8
    const b15 = bytes[15]!;
    if (isVp8Prefix && (b15 === 0x20 || b15 === 0x4c || b15 === 0x58)) {
      return { ok: true, mimeType: "image/webp", ext: "webp" };
    }
    return { ok: false, error: "Malformed WebP: unsupported chunk header" };
  }

  return { ok: false, error: "Unsupported media format: only PNG, JPEG, and WebP are allowed" };
}

/**
 * Reads a `ReadableStream<Uint8Array>` with a hard streaming byte ceiling so chunked requests
 * without `Content-Length` cannot exhaust memory.
 */
export async function readStreamWithByteCap(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; tooLarge: boolean; error: string }> {
  if (!stream) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        return {
          ok: false,
          tooLarge: true,
          error: `Payload exceeds maximum allowed size of ${maxBytes} bytes`,
        };
      }
      chunks.push(value);
    }
  } catch (err) {
    return {
      ok: false,
      tooLarge: false,
      error: `Failed to read stream: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

export function stripHtmlAndControlChars(raw: string): string {
  // Remove tags completely, decode common HTML entities, strip control chars & angle brackets, collapse whitespace
  const withoutTags = raw.replace(/<[^>]*>/g, " ");
  const decoded = withoutTags
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "")
    .replace(/&gt;/gi, "")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      if (!Number.isFinite(code) || code < 0x20 || code === 0x3c || code === 0x3e || code === 0x7f) {
        return "";
      }
      return String.fromCodePoint(Math.min(0x10ffff, code));
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      if (!Number.isFinite(code) || code < 0x20 || code === 0x3c || code === 0x3e || code === 0x7f) {
        return "";
      }
      return String.fromCodePoint(Math.min(0x10ffff, code));
    });
  let clean = "";
  for (let i = 0; i < decoded.length; i += 1) {
    const c = decoded.charCodeAt(i);
    if (c >= 0x20 && c !== 0x7f && c !== 0x3c && c !== 0x3e) {
      clean += decoded[i]!;
    } else if (c === 0x09 || c === 0x0a || c === 0x0d) {
      clean += " ";
    }
  }
  return clean.replace(/\s+/g, " ").trim();
}

/**
 * 7-Layer SSRF URL Validator for Wikimedia Commons image imports.
 * Enforces exact `https://upload.wikimedia.org/wikipedia/commons/...`, no userinfo,
 * no non-default ports, no `..` / encoded traversal, no query/hash.
 */
export function validateWikimediaImportUrl(
  rawUrl: string
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof rawUrl !== "string") {
    return { ok: false, error: "Import URL must be a string" };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 2_048) {
    return { ok: false, error: "Import URL must be between 1 and 2048 characters" };
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const c = trimmed.charCodeAt(i);
    if (c < 0x21 || c === 0x7f) {
      return { ok: false, error: "Import URL contains invalid control or whitespace characters" };
    }
  }
  if (trimmed.includes("\\") || trimmed.includes("?") || trimmed.includes("#")) {
    return { ok: false, error: "Import URL must not contain backslashes, query parameters, or fragments" };
  }

  // Raw authority check before URL parsing (catches empty userinfo like `https://@upload.wikimedia.org/...`)
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx < 0) {
    return { ok: false, error: "Import URL must include https:// scheme" };
  }
  const afterScheme = trimmed.slice(schemeIdx + 3);
  const firstSlash = afterScheme.indexOf("/");
  if (firstSlash < 0) {
    return { ok: false, error: "Import URL must include /wikipedia/commons/ path" };
  }
  const rawAuthority = afterScheme.slice(0, firstSlash);
  const rawPath = afterScheme.slice(firstSlash);
  if (rawAuthority.includes("@")) {
    return { ok: false, error: "Import URL userinfo (@) is strictly forbidden" };
  }
  if (rawAuthority.includes(":")) {
    return { ok: false, error: "Explicit ports are strictly forbidden in import URLs" };
  }
  if (
    rawPath.includes("..") ||
    /%2e/i.test(rawPath) ||
    /%2f/i.test(rawPath) ||
    /%5c/i.test(rawPath) ||
    /%00/i.test(rawPath)
  ) {
    return { ok: false, error: "Path traversal segments are strictly forbidden in import URLs" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Malformed import URL" };
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, error: "Import URL userinfo is strictly forbidden" };
  }
  if (parsed.port !== "") {
    return { ok: false, error: "Non-default ports are strictly forbidden" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Only https:// URLs are allowed" };
  }
  if (parsed.hostname.toLowerCase() !== "upload.wikimedia.org") {
    return { ok: false, error: "Only upload.wikimedia.org host is permitted" };
  }
  if (!parsed.pathname.startsWith("/wikipedia/commons/") || parsed.pathname.includes("..")) {
    return { ok: false, error: "Import URL path must start with /wikipedia/commons/" };
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return { ok: false, error: "Import URL must not contain query string or fragment" };
  }

  return { ok: true, url: parsed.toString() };
}

export interface WikimediaSearchItem {
  title: string;
  thumbUrl: string;
  width: number;
  height: number;
  mimeType: AllowedMediaMime;
  license: string;
  attribution: string;
  descriptionUrl?: string;
}

interface WikimediaRawExtMetaEntry {
  value?: string;
}

interface WikimediaRawImageInfo {
  url?: string;
  thumburl?: string;
  descriptionurl?: string;
  mime?: string;
  width?: number;
  height?: number;
  thumbwidth?: number;
  thumbheight?: number;
  extmetadata?: {
    LicenseShortName?: WikimediaRawExtMetaEntry;
    Artist?: WikimediaRawExtMetaEntry;
    Credit?: WikimediaRawExtMetaEntry;
    ObjectName?: WikimediaRawExtMetaEntry;
  };
}

interface WikimediaRawPage {
  title?: string;
  imageinfo?: WikimediaRawImageInfo[];
}

const ALLOWED_WIKIMEDIA_MIMES = new Set<string>(["image/jpeg", "image/png", "image/webp"]);

function normalizeWikimediaThumbUrl(rawThumb: string): string {
  const trimmed = rawThumb.trim();
  if (
    !trimmed ||
    trimmed.includes("\\") ||
    trimmed.includes("@") ||
    trimmed.includes("..") ||
    /%2e|%2f|%5c|%00/i.test(trimmed)
  ) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.port === "" &&
      (host === "upload.wikimedia.org" || host === "thumb.wikimedia.org") &&
      parsed.pathname.startsWith("/wikipedia/commons/")
    ) {
      return `https://upload.wikimedia.org${parsed.pathname}`;
    }
  } catch {
    // Fall through to strict validator rejection
  }
  return trimmed;
}

export function filterWikimediaSearchPages(
  pages: readonly WikimediaRawPage[],
  limit: number
): WikimediaSearchItem[] {
  const results: WikimediaSearchItem[] = [];
  const seenUrls = new Set<string>();

  for (const page of pages) {
    if (results.length >= limit) break;
    const info = Array.isArray(page.imageinfo) ? page.imageinfo[0] : undefined;
    if (!info) continue;

    const mime = typeof info.mime === "string" ? info.mime.toLowerCase() : "";
    if (!ALLOWED_WIKIMEDIA_MIMES.has(mime)) continue;

    const width = Number(info.width ?? 0);
    const height = Number(info.height ?? 0);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 64 || height < 64) {
      continue;
    }

    const rawThumb = typeof info.thumburl === "string" ? info.thumburl : "";
    const urlCheck = validateWikimediaImportUrl(normalizeWikimediaThumbUrl(rawThumb));
    if (!urlCheck.ok) continue;
    if (seenUrls.has(urlCheck.url)) continue;

    const rawLicense = stripHtmlAndControlChars(info.extmetadata?.LicenseShortName?.value ?? "");
    if (!rawLicense || !WIKIMEDIA_LICENSE_REGEX.test(rawLicense)) {
      continue;
    }

    const cleanObjectName = stripHtmlAndControlChars(info.extmetadata?.ObjectName?.value ?? "");
    const cleanTitle =
      cleanObjectName ||
      stripHtmlAndControlChars(
        (page.title ?? "").replace(/^File:/i, "").replace(/\.[a-z0-9]+$/i, "")
      ) ||
      "Wikimedia Commons Image";
    const cleanArtist = stripHtmlAndControlChars(
      info.extmetadata?.Artist?.value || info.extmetadata?.Credit?.value || ""
    );

    const rawAttribution = cleanArtist
      ? `${cleanArtist} · ${rawLicense} (Wikimedia Commons)`
      : `${rawLicense} (Wikimedia Commons)`;
    const attribution = rawAttribution.slice(0, MEDIA_MAX_ATTRIBUTION_LEN).trim();

    const descriptionUrl =
      typeof info.descriptionurl === "string" && info.descriptionurl.startsWith("https://commons.wikimedia.org/")
        ? info.descriptionurl
        : undefined;

    seenUrls.add(urlCheck.url);
    results.push({
      title: cleanTitle.slice(0, 120),
      thumbUrl: urlCheck.url,
      width,
      height,
      mimeType: mime as AllowedMediaMime,
      license: rawLicense,
      attribution,
      descriptionUrl,
    });
  }

  return results;
}

class SlidingWindowIpRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxHits: number,
    private readonly windowMs: number,
    private readonly maxIps: number,
    private readonly nowFn: () => number
  ) {}

  public checkAndRecord(ip: string): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const now = this.nowFn();
    const cutoff = now - this.windowMs;
    const key = ip || "unknown";

    let arr = this.hits.get(key);
    if (arr) {
      arr = arr.filter((ts) => ts > cutoff);
    }

    if (!arr || arr.length === 0) {
      if (this.hits.size >= this.maxIps) {
        this.sweepExpired(cutoff);
      }
      if (this.hits.size >= this.maxIps) {
        const oldestKey = this.hits.keys().next().value;
        if (oldestKey !== undefined) {
          this.hits.delete(oldestKey);
        }
      }
      this.hits.set(key, [now]);
      return { allowed: true };
    }

    if (arr.length >= this.maxHits) {
      this.hits.set(key, arr);
      const retryAfterMs = Math.max(1_000, arr[0]! + this.windowMs - now);
      return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1_000) };
    }

    arr.push(now);
    this.hits.set(key, arr);
    return { allowed: true };
  }

  private sweepExpired(cutoff: number): void {
    for (const [k, timestamps] of this.hits.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        this.hits.delete(k);
      } else {
        this.hits.set(k, fresh);
      }
    }
  }
}

export interface MediaStoreOptions {
  mediaDir?: string;
  maxUploadBytes?: number;
  maxJsonBodyBytes?: number;
  maxImportBytes?: number;
  maxDiskFiles?: number;
  maxDiskBytes?: number;
  writeRateLimitMax?: number;
  writeRateLimitWindowMs?: number;
  searchRateLimitMax?: number;
  searchRateLimitWindowMs?: number;
  maxRateLimitIps?: number;
  searchCacheTtlMs?: number;
  searchCacheMaxEntries?: number;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
}

export interface StoreMediaSuccess {
  ok: true;
  sha256: string;
  url: string;
  mimeType: AllowedMediaMime;
  bytes: number;
  deduplicated: boolean;
}

export interface StoreMediaFailure {
  ok: false;
  status: number;
  error: string;
  retryAfterSec?: number;
}

export type StoreMediaResult = StoreMediaSuccess | StoreMediaFailure;

export interface ReadMediaSuccess {
  ok: true;
  sha256: string;
  mimeType: AllowedMediaMime;
  size: number;
  etag: string;
  bytes?: Uint8Array<ArrayBuffer>;
}

export interface ReadMediaFailure {
  ok: false;
  status: 404;
  error: string;
}

export type ReadMediaResult = ReadMediaSuccess | ReadMediaFailure;

export class MarketMediaStore {
  public readonly mediaDir: string;
  public readonly maxUploadBytes: number;
  public readonly maxJsonBodyBytes: number;
  public readonly maxImportBytes: number;
  public readonly maxDiskFiles: number;
  public readonly maxDiskBytes: number;
  private readonly writeLimiter: SlidingWindowIpRateLimiter;
  private readonly searchLimiter: SlidingWindowIpRateLimiter;
  private readonly searchCache = new Map<
    string,
    { fetchedAtMs: number; items: WikimediaSearchItem[] }
  >();
  private readonly searchCacheTtlMs: number;
  private readonly searchCacheMaxEntries: number;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private diskStatsLoaded = false;
  private fileCount = 0;
  private totalBytes = 0;

  constructor(opts: MediaStoreOptions = {}) {
    this.mediaDir = resolve(
      opts.mediaDir ??
        process.env.MERIDIAN_MEDIA_DIR ??
        resolve(import.meta.dir, "../../../data/market-media")
    );
    this.maxUploadBytes = opts.maxUploadBytes ?? MEDIA_MAX_UPLOAD_BYTES;
    this.maxJsonBodyBytes = opts.maxJsonBodyBytes ?? MEDIA_MAX_JSON_BODY_BYTES;
    this.maxImportBytes = opts.maxImportBytes ?? MEDIA_MAX_IMPORT_BYTES;
    this.maxDiskFiles = opts.maxDiskFiles ?? MEDIA_MAX_DISK_FILES;
    this.maxDiskBytes = opts.maxDiskBytes ?? MEDIA_MAX_DISK_BYTES;
    this.searchCacheTtlMs = opts.searchCacheTtlMs ?? MEDIA_SEARCH_CACHE_TTL_MS;
    this.searchCacheMaxEntries = opts.searchCacheMaxEntries ?? MEDIA_SEARCH_CACHE_MAX_ENTRIES;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.nowFn = opts.nowFn ?? (() => Date.now());
    const maxIps = opts.maxRateLimitIps ?? MEDIA_MAX_RATE_LIMIT_IPS;
    this.writeLimiter = new SlidingWindowIpRateLimiter(
      opts.writeRateLimitMax ?? MEDIA_WRITE_LIMIT_MAX,
      opts.writeRateLimitWindowMs ?? MEDIA_WRITE_LIMIT_WINDOW_MS,
      maxIps,
      this.nowFn
    );
    this.searchLimiter = new SlidingWindowIpRateLimiter(
      opts.searchRateLimitMax ?? MEDIA_SEARCH_LIMIT_MAX,
      opts.searchRateLimitWindowMs ?? MEDIA_SEARCH_LIMIT_WINDOW_MS,
      maxIps,
      this.nowFn
    );
  }

  public checkWriteRateLimit(
    clientIp: string
  ): { allowed: true } | { allowed: false; retryAfterSec: number } {
    return this.writeLimiter.checkAndRecord(clientIp);
  }

  public checkSearchRateLimit(
    clientIp: string
  ): { allowed: true } | { allowed: false; retryAfterSec: number } {
    return this.searchLimiter.checkAndRecord(clientIp);
  }

  private ensureDiskStats(): void {
    if (this.diskStatsLoaded) return;
    this.fileCount = 0;
    this.totalBytes = 0;
    if (existsSync(this.mediaDir)) {
      try {
        const entries = readdirSync(this.mediaDir);
        for (const name of entries) {
          if (!MEDIA_FILENAME_REGEX.test(name)) continue;
          const full = resolve(this.mediaDir, name);
          if (!full.startsWith(this.mediaDir + sep)) continue;
          try {
            const st = lstatSync(full);
            if (!st.isSymbolicLink() && st.isFile()) {
              this.fileCount += 1;
              this.totalBytes += st.size;
            }
          } catch {
            // ignore vanished entries
          }
        }
      } catch {
        // ignore read error
      }
    }
    this.diskStatsLoaded = true;
  }

  public storeValidatedBytes(bytes: Uint8Array, maxBytes = this.maxUploadBytes): StoreMediaResult {
    if (bytes.byteLength === 0) {
      return { ok: false, status: 400, error: "Empty media payload" };
    }
    if (bytes.byteLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `Image exceeds maximum size of ${maxBytes} bytes`,
      };
    }

    const sniff = sniffImageBytes(bytes);
    if (!sniff.ok) {
      return { ok: false, status: 415, error: sniff.error };
    }

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const filename = `${sha256}.${sniff.ext}`;
    const targetPath = resolve(this.mediaDir, filename);
    if (!targetPath.startsWith(this.mediaDir + sep)) {
      return { ok: false, status: 400, error: "Invalid media storage path" };
    }

    // Idempotent deduplication before quota check
    if (existsSync(targetPath)) {
      try {
        const st = lstatSync(targetPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          return {
            ok: true,
            sha256,
            url: `/api/markets/media/${filename}`,
            mimeType: sniff.mimeType,
            bytes: st.size,
            deduplicated: true,
          };
        }
        return { ok: false, status: 500, error: "Corrupted media target entry" };
      } catch {
        // proceed to write if vanished
      }
    }

    this.ensureDiskStats();
    if (this.fileCount + 1 > this.maxDiskFiles || this.totalBytes + bytes.byteLength > this.maxDiskBytes) {
      return {
        ok: false,
        status: 507,
        error: "Media storage quota exceeded",
      };
    }

    try {
      mkdirSync(this.mediaDir, { recursive: true });
      const tmpName = `.tmp.${process.pid}.${this.nowFn()}.${Math.random().toString(16).slice(2, 10)}`;
      const tmpPath = resolve(this.mediaDir, tmpName);
      writeFileSync(tmpPath, bytes);
      try {
        renameSync(tmpPath, targetPath);
      } catch (renameErr) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        // Handle concurrent duplicate upload race cleanly
        if (existsSync(targetPath)) {
          const st = lstatSync(targetPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            return {
              ok: true,
              sha256,
              url: `/api/markets/media/${filename}`,
              mimeType: sniff.mimeType,
              bytes: st.size,
              deduplicated: true,
            };
          }
        }
        throw renameErr;
      }
      this.fileCount += 1;
      this.totalBytes += bytes.byteLength;
      return {
        ok: true,
        sha256,
        url: `/api/markets/media/${filename}`,
        mimeType: sniff.mimeType,
        bytes: bytes.byteLength,
        deduplicated: false,
      };
    } catch (err) {
      return {
        ok: false,
        status: 500,
        error: `Failed to persist media file: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  public readFile(filename: string, includeBody: boolean): ReadMediaResult {
    const m = filename.match(MEDIA_FILENAME_REGEX);
    if (!m) {
      return { ok: false, status: 404, error: "Media file not found" };
    }
    const sha256 = m[1]!;
    const ext = m[2]! as AllowedMediaExt;
    const targetPath = resolve(this.mediaDir, filename);
    if (!targetPath.startsWith(this.mediaDir + sep)) {
      return { ok: false, status: 404, error: "Media file not found" };
    }

    try {
      const st = lstatSync(targetPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, status: 404, error: "Media file not found" };
      }
      let bytes: Uint8Array<ArrayBuffer> | undefined;
      if (includeBody) {
        const raw = readFileSync(targetPath);
        bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
        bytes.set(raw);
      }
      return {
        ok: true,
        sha256,
        mimeType: EXT_TO_MIME[ext],
        size: st.size,
        etag: `"${sha256}"`,
        bytes,
      };
    } catch {
      return { ok: false, status: 404, error: "Media file not found" };
    }
  }

  public async searchWikimedia(
    rawQuery: string,
    rawLimit: number,
    clientIp: string
  ): Promise<
    | { ok: true; query: string; items: WikimediaSearchItem[]; cached: boolean }
    | { ok: false; status: number; error: string; retryAfterSec?: number }
  > {
    const rate = this.checkSearchRateLimit(clientIp);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        error: "Too many media search requests; please retry shortly",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const query = stripHtmlAndControlChars(rawQuery);
    if (query.length < 2 || query.length > 100) {
      return { ok: false, status: 400, error: "Search query 'q' must be 2..100 characters" };
    }
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(12, Math.floor(rawLimit)))
      : 8;

    const cacheKey = `${query.toLowerCase()}|${limit}`;
    const now = this.nowFn();
    const cached = this.searchCache.get(cacheKey);
    if (cached && now - cached.fetchedAtMs < this.searchCacheTtlMs) {
      return { ok: true, query, items: cached.items, cached: true };
    }

    const params = new URLSearchParams({
      action: "query",
      format: "json",
      formatversion: "2",
      generator: "search",
      gsrnamespace: "6",
      gsrlimit: "20",
      gsrsearch: `${query} filetype:bitmap`,
      prop: "imageinfo",
      iiprop: "url|extmetadata|mime|size",
      iiurlwidth: "320",
      iiextmetadatafilter: "LicenseShortName|Artist|Credit|ObjectName",
    });

    const apiUrl = `https://commons.wikimedia.org/w/api.php?${params.toString()}`;
    let resp: Response;
    try {
      resp = await this.fetchFn(apiUrl, {
        method: "GET",
        redirect: "error",
        headers: {
          "user-agent": WIKIMEDIA_USER_AGENT,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(5_000),
      });
    } catch (err) {
      return {
        ok: false,
        status: 502,
        error: `Wikimedia Commons search unavailable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!resp.ok) {
      return {
        ok: false,
        status: 502,
        error: `Wikimedia Commons returned HTTP ${resp.status}`,
      };
    }

    let json: { query?: { pages?: WikimediaRawPage[] } };
    try {
      json = (await resp.json()) as { query?: { pages?: WikimediaRawPage[] } };
    } catch {
      return { ok: false, status: 502, error: "Invalid JSON response from Wikimedia Commons" };
    }

    const pages = Array.isArray(json.query?.pages) ? json.query.pages : [];
    const items = filterWikimediaSearchPages(pages, limit);

    if (this.searchCache.size >= this.searchCacheMaxEntries) {
      for (const [k, v] of this.searchCache.entries()) {
        if (now - v.fetchedAtMs >= this.searchCacheTtlMs) {
          this.searchCache.delete(k);
        }
      }
      if (this.searchCache.size >= this.searchCacheMaxEntries) {
        const oldestKey = this.searchCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.searchCache.delete(oldestKey);
        }
      }
    }
    this.searchCache.set(cacheKey, { fetchedAtMs: now, items });

    return { ok: true, query, items, cached: false };
  }

  public async importWikimediaImage(
    rawUrl: string,
    rawAttribution: string | undefined,
    clientIp: string
  ): Promise<
    | (StoreMediaSuccess & { attribution?: string })
    | StoreMediaFailure
  > {
    const rate = this.checkWriteRateLimit(clientIp);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        error: "Media upload/import rate limit exceeded",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const urlCheck = validateWikimediaImportUrl(rawUrl);
    if (!urlCheck.ok) {
      return { ok: false, status: 400, error: urlCheck.error };
    }

    let resp: Response;
    try {
      resp = await this.fetchFn(urlCheck.url, {
        method: "GET",
        redirect: "error",
        headers: {
          "user-agent": WIKIMEDIA_USER_AGENT,
          accept: "image/webp,image/png,image/jpeg",
        },
        signal: AbortSignal.timeout(5_000),
      });
    } catch (err) {
      return {
        ok: false,
        status: 502,
        error: `Blocked or failed upstream image fetch: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // Explicit redirect status defense in case a custom transport returns 3xx instead of rejecting
    if (resp.status >= 300 && resp.status < 400) {
      return { ok: false, status: 400, error: "Upstream redirects are strictly blocked" };
    }
    if (!resp.ok) {
      return { ok: false, status: 502, error: `Upstream returned HTTP ${resp.status}` };
    }

    const contentLen = resp.headers.get("content-length");
    if (contentLen !== null) {
      const parsedLen = Number(contentLen);
      if (Number.isFinite(parsedLen) && parsedLen > this.maxImportBytes) {
        try {
          await resp.body?.cancel();
        } catch {
          // ignore
        }
        return {
          ok: false,
          status: 413,
          error: `Upstream image exceeds ${this.maxImportBytes} byte cap`,
        };
      }
    }

    const streamed = await readStreamWithByteCap(resp.body, this.maxImportBytes);
    if (!streamed.ok) {
      return {
        ok: false,
        status: streamed.tooLarge ? 413 : 502,
        error: streamed.error,
      };
    }

    const stored = this.storeValidatedBytes(streamed.bytes, this.maxImportBytes);
    if (!stored.ok) {
      return stored;
    }

    const cleanAttr =
      typeof rawAttribution === "string"
        ? stripHtmlAndControlChars(rawAttribution).slice(0, MEDIA_MAX_ATTRIBUTION_LEN)
        : "";
    return cleanAttr.length > 0 ? { ...stored, attribution: cleanAttr } : stored;
  }
}

export function buildMediaResponseHeaders(
  mimeType: AllowedMediaMime,
  etag: string,
  contentLength?: number
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": mimeType,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "public, max-age=31536000, immutable",
    "cross-origin-resource-policy": "cross-origin",
    "access-control-allow-origin": "*",
    etag,
  };
  if (contentLength !== undefined) {
    headers["content-length"] = String(contentLength);
  }
  return headers;
}
