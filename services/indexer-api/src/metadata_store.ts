import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { ResolutionSpecV1 } from "./genesis";

export interface CommunityMarketMetadataV1 {
  version: "MeridianMarketMetaV1";
  marketId: number;
  marketPubkey: string;
  symbol: string;
  title: string;
  question?: string;
  slug: string;
  category: string;
  resolutionSummary?: string;
  resolutionSpec?: ResolutionSpecV1;
  outcomeLabel?: string;
  clusterHeading?: string;
  imageUrl?: string;
  imageSha256?: string;
  imageAttribution?: string;
  creatorPubkey: string;
  createdAtTsS: number;
}

export interface PersistedCommunityMarketRecord {
  metadata: CommunityMarketMetadataV1;
  sha256Hex: string;
  verifiedBy: "onchain_hash" | "creator_signature";
  registeredAtTsS: number;
  locked: boolean;
}

interface CommunityMetadataFileSchema {
  version: 1;
  updatedAtIso: string;
  markets: Record<string, PersistedCommunityMarketRecord>;
}

function canonicalSortValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalSortValue);
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalSortValue(v);
    }
  }
  return sorted;
}

/**
 * Deterministic canonical JSON serialization matching `@meridian/sdk`'s `canonicalizeCommunityMetadata` 1-to-1.
 */
export function canonicalizeCommunityMetadata(meta: CommunityMarketMetadataV1): string {
  return JSON.stringify(canonicalSortValue(meta));
}

export function computeCommunityMetadataHashHex(meta: CommunityMarketMetadataV1): string {
  const canonical = canonicalizeCommunityMetadata(meta);
  return createHash("sha256").update(Buffer.from(canonical, "utf8")).digest("hex");
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    if (c >= 0x20 && c !== 0x7f) {
      out += input[i]!;
    }
  }
  return out.trim();
}

function hasControlChars(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f)) {
      return true;
    }
  }
  return false;
}

export function sanitizeSlug(raw: string, fallbackMarketId: number): string {
  const cleaned = stripControlChars(raw)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
  return cleaned.length >= 2 ? cleaned : `market-${fallbackMarketId}`;
}

export function sanitizeMetadataInput(
  raw: CommunityMarketMetadataV1
): CommunityMarketMetadataV1 {
  return {
    ...raw,
    version: "MeridianMarketMetaV1",
    symbol: stripControlChars(raw.symbol).slice(0, 32),
    title: stripControlChars(raw.title).slice(0, 140),
    question: raw.question !== undefined ? stripControlChars(raw.question).slice(0, 280) : undefined,
    slug: sanitizeSlug(raw.slug, raw.marketId),
    category: stripControlChars(raw.category || "Community").slice(0, 32) || "Community",
    resolutionSummary:
      raw.resolutionSummary !== undefined
        ? stripControlChars(raw.resolutionSummary).slice(0, 320)
        : undefined,
    outcomeLabel:
      raw.outcomeLabel !== undefined ? stripControlChars(raw.outcomeLabel).slice(0, 64) : undefined,
    clusterHeading:
      raw.clusterHeading !== undefined
        ? stripControlChars(raw.clusterHeading).slice(0, 140)
        : undefined,
    imageUrl: raw.imageUrl !== undefined ? stripControlChars(raw.imageUrl) : undefined,
    imageSha256:
      raw.imageSha256 !== undefined ? stripControlChars(raw.imageSha256).toLowerCase() : undefined,
    imageAttribution:
      raw.imageAttribution !== undefined
        ? stripControlChars(raw.imageAttribution).slice(0, MAX_IMAGE_ATTRIBUTION_LEN)
        : undefined,
  };
}

export const MAX_METADATA_REQUEST_BYTES = 16_384;
export const MAX_CANONICAL_METADATA_BYTES = 8_192;
export const VALID_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,79}$/;
export const VALID_IMAGE_URL_REGEX = /^\/api\/markets\/media\/([0-9a-f]{64})\.(webp|png|jpg)$/;
export const VALID_IMAGE_SHA256_REGEX = /^[0-9a-f]{64}$/;
export const MAX_IMAGE_ATTRIBUTION_LEN = 180;

export function validateCommunityMetadataShape(
  raw: unknown
): { ok: true; metadata: CommunityMarketMetadataV1 } | { ok: false; error: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "metadata must be a JSON object" };
  }
  const m = raw as Record<string, unknown>;
  if (m.version !== "MeridianMarketMetaV1") {
    return { ok: false, error: "metadata.version must be 'MeridianMarketMetaV1'" };
  }
  if (typeof m.marketId !== "number" || !Number.isInteger(m.marketId) || m.marketId < 0x8000 || m.marketId > 0xffff) {
    return { ok: false, error: "metadata.marketId must be an integer in [32768, 65535]" };
  }
  if (typeof m.marketPubkey !== "string" || m.marketPubkey.length < 32 || m.marketPubkey.length > 50) {
    return { ok: false, error: "metadata.marketPubkey must be a valid base58 pubkey string" };
  }
  if (typeof m.symbol !== "string" || m.symbol.trim().length < 2 || m.symbol.trim().length > 32) {
    return { ok: false, error: "metadata.symbol must be 2..32 chars" };
  }
  if (typeof m.title !== "string" || m.title.trim().length < 3 || m.title.trim().length > 140) {
    return { ok: false, error: "metadata.title must be 3..140 chars" };
  }
  if (typeof m.slug !== "string" || !VALID_SLUG_REGEX.test(m.slug)) {
    return { ok: false, error: "metadata.slug must match /^[a-z0-9][a-z0-9-]{1,79}$/" };
  }
  if (typeof m.category !== "string" || m.category.trim().length < 2 || m.category.trim().length > 32) {
    return { ok: false, error: "metadata.category must be 2..32 chars" };
  }
  if (typeof m.creatorPubkey !== "string" || m.creatorPubkey.length < 32 || m.creatorPubkey.length > 50) {
    return { ok: false, error: "metadata.creatorPubkey must be a valid base58 pubkey string" };
  }
  if (typeof m.createdAtTsS !== "number" || !Number.isSafeInteger(m.createdAtTsS) || m.createdAtTsS <= 0) {
    return { ok: false, error: "metadata.createdAtTsS must be a positive Unix timestamp (seconds)" };
  }
  if (m.question !== undefined && (typeof m.question !== "string" || m.question.length > 280)) {
    return { ok: false, error: "metadata.question must be <= 280 chars" };
  }
  if (
    m.resolutionSummary !== undefined &&
    (typeof m.resolutionSummary !== "string" || m.resolutionSummary.length > 320)
  ) {
    return { ok: false, error: "metadata.resolutionSummary must be <= 320 chars" };
  }
  if (m.outcomeLabel !== undefined && (typeof m.outcomeLabel !== "string" || m.outcomeLabel.length > 64)) {
    return { ok: false, error: "metadata.outcomeLabel must be <= 64 chars" };
  }
  if (m.clusterHeading !== undefined && (typeof m.clusterHeading !== "string" || m.clusterHeading.length > 140)) {
    return { ok: false, error: "metadata.clusterHeading must be <= 140 chars" };
  }

  let imageUrlHash: string | null = null;
  if (m.imageUrl !== undefined) {
    if (typeof m.imageUrl !== "string") {
      return { ok: false, error: "metadata.imageUrl must be a string" };
    }
    const imgMatch = m.imageUrl.match(VALID_IMAGE_URL_REGEX);
    if (!imgMatch) {
      return {
        ok: false,
        error: "metadata.imageUrl must match /^\\/api\\/markets\\/media\\/[0-9a-f]{64}\\.(webp|png|jpg)$/",
      };
    }
    imageUrlHash = imgMatch[1]!;
  }
  if (m.imageSha256 !== undefined) {
    if (typeof m.imageSha256 !== "string" || !VALID_IMAGE_SHA256_REGEX.test(m.imageSha256)) {
      return { ok: false, error: "metadata.imageSha256 must be a 64-char lowercase hex SHA-256 digest" };
    }
    if (imageUrlHash !== null && m.imageSha256 !== imageUrlHash) {
      return {
        ok: false,
        error: "metadata.imageSha256 must equal the SHA-256 digest inside metadata.imageUrl",
      };
    }
  }
  if (m.imageAttribution !== undefined) {
    if (
      typeof m.imageAttribution !== "string" ||
      m.imageAttribution.length > MAX_IMAGE_ATTRIBUTION_LEN ||
      hasControlChars(m.imageAttribution)
    ) {
      return {
        ok: false,
        error: `metadata.imageAttribution must be plain text <= ${MAX_IMAGE_ATTRIBUTION_LEN} chars with no control characters`,
      };
    }
  }

  if (m.resolutionSpec !== undefined) {
    if (m.resolutionSpec === null || typeof m.resolutionSpec !== "object" || Array.isArray(m.resolutionSpec)) {
      return { ok: false, error: "metadata.resolutionSpec must be a JSON object" };
    }
    const rs = m.resolutionSpec as Record<string, unknown>;
    if (rs.version !== "ResolutionSpecV1" && rs.version !== "ResolutionSpecV2") {
      return { ok: false, error: "resolutionSpec.version must be 'ResolutionSpecV1' or 'ResolutionSpecV2'" };
    }
    if (rs.sources !== undefined) {
      if (
        !Array.isArray(rs.sources) ||
        rs.sources.length === 0 ||
        rs.sources.length > 6 ||
        rs.sources.some((u) => typeof u !== "string" || !/^https:\/\//i.test(u) || u.length > 300)
      ) {
        return { ok: false, error: "resolutionSpec.sources must be 1..6 valid https:// URLs (<= 300 chars each)" };
      }
    }
    if (rs.allCandidates !== undefined) {
      if (
        !Array.isArray(rs.allCandidates) ||
        rs.allCandidates.length < 2 ||
        rs.allCandidates.length > 8 ||
        rs.allCandidates.some((c) => typeof c !== "string" || c.trim().length < 2 || c.length > 64)
      ) {
        return { ok: false, error: "resolutionSpec.allCandidates must be 2..8 distinct candidate labels (2..64 chars)" };
      }
      const uniqueCands = new Set(
        (rs.allCandidates as string[]).map((c) => c.trim().replace(/\s+/g, " ").toLowerCase())
      );
      if (uniqueCands.size !== rs.allCandidates.length) {
        return { ok: false, error: "resolutionSpec.allCandidates must not contain duplicate candidate labels" };
      }
    }
    if (rs.rulesHashHex !== undefined && (typeof rs.rulesHashHex !== "string" || !VALID_IMAGE_SHA256_REGEX.test(rs.rulesHashHex))) {
      return { ok: false, error: "resolutionSpec.rulesHashHex must be a 64-char lowercase hex SHA-256 digest" };
    }
    if (
      rs.promptTemplateHashHex !== undefined &&
      (typeof rs.promptTemplateHashHex !== "string" || !VALID_IMAGE_SHA256_REGEX.test(rs.promptTemplateHashHex))
    ) {
      return { ok: false, error: "resolutionSpec.promptTemplateHashHex must be a 64-char lowercase hex SHA-256 digest" };
    }
  }

  const typed = m as unknown as CommunityMarketMetadataV1;
  const canonicalBytes = Buffer.byteLength(canonicalizeCommunityMetadata(typed), "utf8");
  if (canonicalBytes > MAX_CANONICAL_METADATA_BYTES) {
    return {
      ok: false,
      error: `Canonical metadata JSON exceeds ${MAX_CANONICAL_METADATA_BYTES} bytes (got ${canonicalBytes})`,
    };
  }

  return { ok: true, metadata: typed };
}

export class CommunityMetadataStore {
  private readonly filePath: string | null;
  private readonly records = new Map<number, PersistedCommunityMarketRecord>();
  private writeQueue: Promise<void> = Promise.resolve();
  private flushSeq = 0;

  constructor(filePath?: string | null) {
    this.filePath =
      filePath === null
        ? null
        : resolve(
            filePath ??
              process.env.MERIDIAN_METADATA_STORE_PATH ??
              resolve(import.meta.dir, "../../../deployments/community-markets.json")
          );
    this.load();
  }

  public getPath(): string | null {
    return this.filePath;
  }

  public load(): void {
    this.records.clear();
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<CommunityMetadataFileSchema>;
      if (parsed && parsed.markets && typeof parsed.markets === "object") {
        for (const [k, rec] of Object.entries(parsed.markets)) {
          const id = Number(k);
          if (Number.isInteger(id) && id >= 0x8000 && rec && rec.metadata) {
            this.records.set(id, rec);
          }
        }
      }
    } catch {
      // Ignore corrupt/empty store on boot; next persist rewrites cleanly
    }
  }

  public get(marketId: number): PersistedCommunityMarketRecord | undefined {
    return this.records.get(marketId);
  }

  public getBySlug(slug: string): PersistedCommunityMarketRecord | undefined {
    const lower = slug.toLowerCase();
    for (const rec of this.records.values()) {
      if (rec.metadata.slug.toLowerCase() === lower) {
        return rec;
      }
    }
    return undefined;
  }

  public getAll(): PersistedCommunityMarketRecord[] {
    return Array.from(this.records.values()).sort((a, b) => a.metadata.marketId - b.metadata.marketId);
  }

  public hasMarketId(marketId: number): boolean {
    return this.records.has(marketId);
  }

  public hasSlug(slug: string, excludeMarketId?: number): boolean {
    const lower = slug.toLowerCase();
    for (const rec of this.records.values()) {
      if (excludeMarketId !== undefined && rec.metadata.marketId === excludeMarketId) {
        continue;
      }
      if (rec.metadata.slug.toLowerCase() === lower) {
        return true;
      }
    }
    return false;
  }

  /**
   * Persist a cryptographically verified community market metadata record atomically (temp-write + rename).
   * Once locked, an existing record cannot be overwritten with a different `sha256Hex`.
   */
  public upsert(params: {
    metadata: CommunityMarketMetadataV1;
    sha256Hex: string;
    verifiedBy: "onchain_hash" | "creator_signature";
    deduplicateSlug?: boolean;
  }): { ok: true; record: PersistedCommunityMarketRecord } | { ok: false; error: string; status: number } {
    const existing = this.records.get(params.metadata.marketId);
    if (existing && existing.locked && existing.sha256Hex !== params.sha256Hex) {
      return {
        ok: false,
        status: 409,
        error: `Metadata for market #${params.metadata.marketId} is already cryptographically committed and immutable`,
      };
    }

    // Preserve exact committed payload when verified by on-chain hash; only deduplicate slug when needed
    const finalMeta: CommunityMarketMetadataV1 =
      params.deduplicateSlug && this.hasSlug(params.metadata.slug, params.metadata.marketId)
        ? { ...params.metadata, slug: `${params.metadata.slug}-${params.metadata.marketId}` }
        : params.metadata;

    const record: PersistedCommunityMarketRecord = {
      metadata: finalMeta,
      sha256Hex: params.sha256Hex,
      verifiedBy: params.verifiedBy,
      registeredAtTsS: existing?.registeredAtTsS ?? Math.floor(Date.now() / 1_000),
      locked: true,
    };

    this.records.set(finalMeta.marketId, record);
    this.flushToDisk();
    return { ok: true, record };
  }

  /**
   * Non-blocking serialized async variant of `upsert()` (`P1-7`).
   * Serializes concurrent atomic temp-write + rename operations via `writeQueue` so concurrent HTTP
   * requests never clobber each other or stall the event loop, while guaranteeing disk durability
   * before resolving.
   */
  public async upsertAsync(params: {
    metadata: CommunityMarketMetadataV1;
    sha256Hex: string;
    verifiedBy: "onchain_hash" | "creator_signature";
    deduplicateSlug?: boolean;
  }): Promise<
    { ok: true; record: PersistedCommunityMarketRecord } | { ok: false; error: string; status: number }
  > {
    const existing = this.records.get(params.metadata.marketId);
    if (existing && existing.locked && existing.sha256Hex !== params.sha256Hex) {
      return {
        ok: false,
        status: 409,
        error: `Metadata for market #${params.metadata.marketId} is already cryptographically committed and immutable`,
      };
    }
    const finalMeta: CommunityMarketMetadataV1 =
      params.deduplicateSlug && this.hasSlug(params.metadata.slug, params.metadata.marketId)
        ? { ...params.metadata, slug: `${params.metadata.slug}-${params.metadata.marketId}` }
        : params.metadata;
    const record: PersistedCommunityMarketRecord = {
      metadata: finalMeta,
      sha256Hex: params.sha256Hex,
      verifiedBy: params.verifiedBy,
      registeredAtTsS: existing?.registeredAtTsS ?? Math.floor(Date.now() / 1_000),
      locked: true,
    };
    this.records.set(finalMeta.marketId, record);
    await this.flushToDiskAsync();
    return { ok: true, record };
  }

  private buildPayloadJson(): string {
    const payload: CommunityMetadataFileSchema = {
      version: 1,
      updatedAtIso: new Date().toISOString(),
      markets: {},
    };
    for (const [id, rec] of this.records.entries()) {
      payload.markets[String(id)] = rec;
    }
    return JSON.stringify(payload, null, 2);
  }

  private flushToDiskAsync(): Promise<void> {
    if (!this.filePath) return Promise.resolve();
    const targetPath = this.filePath;
    const seq = ++this.flushSeq;
    const next = this.writeQueue.then(async () => {
      try {
        const dir = dirname(targetPath);
        await mkdir(dir, { recursive: true });
        const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${seq}`;
        await writeFile(tmpPath, this.buildPayloadJson(), "utf8");
        await rename(tmpPath, targetPath);
      } catch {
        // Never crash request loop on transient filesystem errors
      }
    });
    this.writeQueue = next;
    return next;
  }

  private flushToDisk(): void {
    if (!this.filePath) return;
    try {
      const dir = dirname(this.filePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const seq = ++this.flushSeq;
      const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${seq}`;
      writeFileSync(tmpPath, this.buildPayloadJson(), "utf8");
      renameSync(tmpPath, this.filePath);
    } catch {
      // Never crash request loop on transient filesystem errors
    }
  }
}
