import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalizeCommunityMetadata as sdkCanonicalizeMetadata,
  computeMetadataHashHex as sdkComputeMetadataHashHex,
  type CommunityMarketMetadataV1 as SdkCommunityMarketMetadataV1,
} from "../../../packages/sdk/src/index.js";
import {
  DISC_MARKET_STATE,
  INSTRUMENT_BINARY_OUTCOME,
  MARKET_STATE_SIZE,
  MICRO_FLAG_ISOLATED,
  RESOLUTION_PARAMETRIC_PYTH,
} from "../src/decoders";
import {
  WIKIMEDIA_USER_AGENT,
  filterWikimediaSearchPages,
  sniffImageBytes,
  validateWikimediaImportUrl,
} from "../src/media_store";
import {
  canonicalizeCommunityMetadata as apiCanonicalizeMetadata,
  computeCommunityMetadataHashHex as apiComputeMetadataHashHex,
  sanitizeMetadataInput,
  validateCommunityMetadataShape,
  type CommunityMarketMetadataV1,
} from "../src/metadata_store";
import { deriveMarketPda, deriveMarketVaultPda, deriveSlabPda } from "../src/pda";
import { startIndexerServer } from "../src/server";
import { Keypair } from "../src/solana_lite";

function toStrictBytes(src: Uint8Array | readonly number[] | string): Uint8Array<ArrayBuffer> {
  const raw = typeof src === "string" ? Buffer.from(src, "utf8") : src;
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  out.set(raw);
  return out;
}

// Minimal structurally valid 1x1 PNG (67 bytes) with exact signature + IHDR(1x1) + IDAT + IEND
function makeValidPng(width = 1, height = 1, extraBytes = 0): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(67 + extraBytes));
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const v = new DataView(buf.buffer);
  // IHDR length = 13
  v.setUint32(8, 13, false);
  // 'IHDR'
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  v.setUint32(16, width, false);
  v.setUint32(20, height, false);
  buf[24] = 8; // bit depth
  buf[25] = 2; // color type RGB
  // IEND stub
  buf.set([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82], 33);
  if (extraBytes > 0) {
    buf.fill(0x41, 67);
  }
  return buf;
}

// Minimal valid JPEG (FF D8 FF E0 JFIF + EOI FF D9)
function makeValidJpeg(tag = 0): Uint8Array<ArrayBuffer> {
  return toStrictBytes([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x00, 0x00, 0x01, 0x00, 0x01, tag & 0xff, 0x00, 0xff, 0xd9,
  ]);
}

// Minimal valid WebP (RIFF + WEBP + VP8L)
function makeValidWebp(tag = 0): Uint8Array<ArrayBuffer> {
  return toStrictBytes([
    0x52, 0x49, 0x46, 0x46, // RIFF
    0x14, 0x00, 0x00, 0x00, // file size - 8
    0x57, 0x45, 0x42, 0x50, // WEBP
    0x56, 0x50, 0x38, 0x4c, // VP8L
    0x08, 0x00, 0x00, 0x00, // chunk size
    0x2f, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, tag & 0xff,
  ]);
}

function makeTempPaths(label: string) {
  const suffix = `${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  return {
    mediaDir: join(tmpdir(), `meridian-v74-media-${suffix}`),
    metaPath: join(tmpdir(), `meridian-v74-meta-${suffix}.json`),
  };
}

describe("MERIDIAN V7.4 Fort-Knox Media Store, SSRF-Proof Wikimedia & Metadata Compatibility", () => {
  test("1. Magic-byte sniffer strictly rejects SVG, HTML, XML, GIF, BMP, ICO, PDF, and oversized PNG dims (415)", async () => {
    const { mediaDir, metaPath } = makeTempPaths("sniff");
    const rt = startIndexerServer({
      port: 0,
      richDemo: false,
      metadataStorePath: metaPath,
      mediaDir,
    });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const maliciousPayloads: Array<{ name: string; bytes: Uint8Array<ArrayBuffer>; claimedMime: string }> = [
        {
          name: "SVG with script spoofed as image/png",
          bytes: toStrictBytes('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
          claimedMime: "image/png",
        },
        {
          name: "BOM + whitespace + SVG spoofed as image/webp",
          bytes: toStrictBytes(
            Buffer.concat([
              Buffer.from([0xef, 0xbb, 0xbf, 0x20, 0x0a]),
              Buffer.from('<svg onload="alert(1)"/>'),
            ])
          ),
          claimedMime: "image/webp",
        },
        {
          name: "HTML document spoofed as image/jpeg",
          bytes: toStrictBytes("<!DOCTYPE html><html><body><script>alert(1)</script></body></html>"),
          claimedMime: "image/jpeg",
        },
        {
          name: "XML header spoofed as image/png",
          bytes: toStrictBytes('<?xml version="1.0"?><!DOCTYPE foo><root/>'),
          claimedMime: "image/png",
        },
        {
          name: "GIF89a spoofed as image/png",
          bytes: toStrictBytes([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0]),
          claimedMime: "image/png",
        },
        {
          name: "BMP spoofed as image/jpeg",
          bytes: toStrictBytes([0x42, 0x4d, 0x3a, 0x00, 0x00, 0x00, 0, 0, 0, 0, 0x36, 0, 0, 0, 0x28, 0]),
          claimedMime: "image/jpeg",
        },
        {
          name: "ICO spoofed as image/png",
          bytes: toStrictBytes([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0]),
          claimedMime: "image/png",
        },
        {
          name: "PDF spoofed as image/webp",
          bytes: toStrictBytes("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n"),
          claimedMime: "image/webp",
        },
        {
          name: "PNG with dims > 4096 (decompression bomb)",
          bytes: makeValidPng(8192, 16),
          claimedMime: "image/png",
        },
        {
          name: "PNG with 0 width",
          bytes: makeValidPng(0, 64),
          claimedMime: "image/png",
        },
        {
          name: "WebP with invalid chunk",
          bytes: toStrictBytes([
            0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00,
            0x57, 0x45, 0x42, 0x50, 0x42, 0x41, 0x44, 0x21,
          ]),
          claimedMime: "image/webp",
        },
      ];

      for (const tc of maliciousPayloads) {
        const sniff = sniffImageBytes(tc.bytes);
        expect(sniff.ok).toBe(false);

        const resp = await fetch(`${baseUrl}/api/markets/media`, {
          method: "POST",
          headers: { "content-type": tc.claimedMime },
          body: tc.bytes,
        });
        expect(resp.status).toBe(415);
      }

      // JSON base64 SVG spoof also rejected with 415
      const svgB64 = Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64");
      const jsonSvgResp = await fetch(`${baseUrl}/api/markets/media`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dataBase64: svgB64, mimeType: "image/png" }),
      });
      expect(jsonSvgResp.status).toBe(415);
    } finally {
      rt.stop();
      rmSync(mediaDir, { recursive: true, force: true });
      rmSync(metaPath, { force: true });
    }
  });

  test("2. PNG, JPEG (JSON base64), WebP upload + idempotent dedup + Fort-Knox headers + HEAD + 304 ETag", async () => {
    const { mediaDir, metaPath } = makeTempPaths("upload");
    const rt = startIndexerServer({
      port: 0,
      richDemo: false,
      metadataStorePath: metaPath,
      mediaDir,
    });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      // 2a. Raw binary PNG upload
      const pngBytes = makeValidPng(128, 128);
      const expectedPngSha = createHash("sha256").update(pngBytes).digest("hex");
      const up1 = await fetch(`${baseUrl}/api/markets/media`, {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: pngBytes,
      });
      expect(up1.status).toBe(200);
      const up1Json = (await up1.json()) as {
        ok: boolean;
        sha256: string;
        url: string;
        mimeType: string;
        bytes: number;
        deduplicated: boolean;
      };
      expect(up1Json).toEqual({
        ok: true,
        sha256: expectedPngSha,
        url: `/api/markets/media/${expectedPngSha}.png`,
        mimeType: "image/png",
        bytes: pngBytes.byteLength,
        deduplicated: false,
      });

      // 2b. Identical PNG upload deduplicates cleanly
      const up1Dup = await fetch(`${baseUrl}/api/markets/media`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: pngBytes,
      });
      expect(up1Dup.status).toBe(200);
      const up1DupJson = (await up1Dup.json()) as { deduplicated: boolean; sha256: string; url: string };
      expect(up1DupJson.deduplicated).toBe(true);
      expect(up1DupJson.sha256).toBe(expectedPngSha);
      expect(up1DupJson.url).toBe(`/api/markets/media/${expectedPngSha}.png`);

      // 2c. JSON base64 JPEG upload on /v1/markets/media — sniffer overrides spoofed mimeType!
      const jpgBytes = makeValidJpeg(7);
      const expectedJpgSha = createHash("sha256").update(jpgBytes).digest("hex");
      const upJpg = await fetch(`${baseUrl}/v1/markets/media`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          dataBase64: Buffer.from(jpgBytes).toString("base64"),
          mimeType: "image/png", // ignored by magic-byte sniffer
        }),
      });
      expect(upJpg.status).toBe(200);
      const upJpgJson = (await upJpg.json()) as { sha256: string; url: string; mimeType: string };
      expect(upJpgJson.sha256).toBe(expectedJpgSha);
      expect(upJpgJson.url).toBe(`/api/markets/media/${expectedJpgSha}.jpg`);
      expect(upJpgJson.mimeType).toBe("image/jpeg");

      // 2d. Raw WebP upload
      const webpBytes = makeValidWebp(3);
      const expectedWebpSha = createHash("sha256").update(webpBytes).digest("hex");
      const upWebp = await fetch(`${baseUrl}/api/markets/media`, {
        method: "POST",
        headers: { "content-type": "image/webp" },
        body: webpBytes,
      });
      expect(upWebp.status).toBe(200);
      const upWebpJson = (await upWebp.json()) as { sha256: string; url: string; mimeType: string };
      expect(upWebpJson.url).toBe(`/api/markets/media/${expectedWebpSha}.webp`);
      expect(upWebpJson.mimeType).toBe("image/webp");

      // 2e. GET /api/markets/media/:file verifies exact bytes & ALL mandatory security/cache headers
      const getPng = await fetch(`${baseUrl}${up1Json.url}`);
      expect(getPng.status).toBe(200);
      expect(getPng.headers.get("content-type")).toBe("image/png");
      expect(getPng.headers.get("x-content-type-options")).toBe("nosniff");
      expect(getPng.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(getPng.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(getPng.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
      expect(getPng.headers.get("access-control-allow-origin")).toBe("*");
      expect(getPng.headers.get("etag")).toBe(`"${expectedPngSha}"`);
      const fetchedBytes = new Uint8Array(await getPng.arrayBuffer());
      expect(Buffer.from(fetchedBytes).equals(Buffer.from(pngBytes))).toBe(true);

      // 2f. HEAD returns 200 with empty body & exact headers
      const headPng = await fetch(`${baseUrl}/v1/markets/media/${expectedPngSha}.png`, {
        method: "HEAD",
      });
      expect(headPng.status).toBe(200);
      expect(headPng.headers.get("content-type")).toBe("image/png");
      expect(headPng.headers.get("x-content-type-options")).toBe("nosniff");
      expect(headPng.headers.get("etag")).toBe(`"${expectedPngSha}"`);
      expect((await headPng.arrayBuffer()).byteLength).toBe(0);

      // 2g. Conditional GET with If-None-Match returns 304 Not Modified
      const notMod = await fetch(`${baseUrl}${up1Json.url}`, {
        headers: { "if-none-match": `"${expectedPngSha}"` },
      });
      expect(notMod.status).toBe(304);
      expect(notMod.headers.get("etag")).toBe(`"${expectedPngSha}"`);
      expect(notMod.headers.get("x-content-type-options")).toBe("nosniff");
    } finally {
      rt.stop();
      rmSync(mediaDir, { recursive: true, force: true });
      rmSync(metaPath, { force: true });
    }
  });

  test("3. Path traversal, invalid filenames, and symlinks strictly return 404", async () => {
    const { mediaDir, metaPath } = makeTempPaths("traversal");
    const secretFile = join(tmpdir(), `meridian-v74-secret-${process.pid}-${Date.now()}.txt`);
    writeFileSync(secretFile, "TOP_SECRET_DATA", "utf8");
    const rt = startIndexerServer({
      port: 0,
      richDemo: false,
      metadataStorePath: metaPath,
      mediaDir,
    });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const badPaths = [
        "/api/markets/media/../../etc/passwd",
        "/api/markets/media/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
        "/api/markets/media/..%5c..%5cpackage.json",
        "/api/markets/media/not-a-sha256.png",
        `/api/markets/media/${"a".repeat(64)}.svg`,
        `/api/markets/media/${"A".repeat(64)}.png`,
        `/api/markets/media/${"a".repeat(63)}.png`,
        `/v1/markets/media/${"0".repeat(64)}.png`,
      ];
      for (const p of badPaths) {
        const res = await fetch(`${baseUrl}${p}`);
        expect(res.status).toBe(404);
      }

      // Symlink defense-in-depth (create symlink inside mediaDir if OS permissions allow)
      mkdirSync(mediaDir, { recursive: true });
      const symlinkName = `${"f".repeat(64)}.png`;
      const symlinkTarget = join(mediaDir, symlinkName);
      let symlinkCreated = false;
      try {
        symlinkSync(secretFile, symlinkTarget);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode may disallow unprivileged symlinks
      }
      if (symlinkCreated) {
        const symRes = await fetch(`${baseUrl}/api/markets/media/${symlinkName}`);
        expect(symRes.status).toBe(404);
      }
    } finally {
      rt.stop();
      rmSync(mediaDir, { recursive: true, force: true });
      rmSync(metaPath, { force: true });
      rmSync(secretFile, { force: true });
    }
  });

  test("4. Hard byte caps (>256 KB fixed, >256 KB chunked stream, >360 KB JSON, >256 KB decoded JSON) return 413", async () => {
    const { mediaDir, metaPath } = makeTempPaths("cap");
    const rt = startIndexerServer({
      port: 0,
      richDemo: false,
      metadataStorePath: metaPath,
      mediaDir,
    });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      // 4a. Fixed-size binary > 256 KB -> 413
      const bigPng = makeValidPng(64, 64, 265_000);
      const fixedResp = await fetch(`${baseUrl}/api/markets/media`, {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: bigPng,
      });
      expect(fixedResp.status).toBe(413);

      // 4b. Chunked streaming upload without Content-Length > 256 KB -> 413
      const chunkedStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(makeValidPng(64, 64));
          const chunk = new Uint8Array(65_536).fill(0x55);
          for (let i = 0; i < 5; i += 1) {
            controller.enqueue(chunk);
          }
          controller.close();
        },
      });
      const chunkedResp = await fetch(`${baseUrl}/api/markets/media`, {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: chunkedStream,
      });
      expect(chunkedResp.status).toBe(413);

      // 4c. JSON body > 360 KB -> 413
      const hugeJson = JSON.stringify({ dataBase64: "A".repeat(380_000) });
      const hugeJsonResp = await fetch(`${baseUrl}/api/markets/media`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: hugeJson,
      });
      expect(hugeJsonResp.status).toBe(413);

      // 4d. JSON body <= 360 KB raw, but decoded > 256 KB (264 KB -> ~352 KB base64) -> 413
      const decodedTooBig = makeValidPng(64, 64, 264_000);
      const decodedTooBigB64 = Buffer.from(decodedTooBig).toString("base64");
      expect(decodedTooBigB64.length).toBeLessThan(368_640);
      const decodedResp = await fetch(`${baseUrl}/api/markets/media`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dataBase64: decodedTooBigB64 }),
      });
      expect(decodedResp.status).toBe(413);
    } finally {
      rt.stop();
      rmSync(mediaDir, { recursive: true, force: true });
      rmSync(metaPath, { force: true });
    }
  });

  test("5. Per-IP sliding-window write rate limit returns 429 + Retry-After", async () => {
    const { mediaDir, metaPath } = makeTempPaths("ratelimit");
    const rt = startIndexerServer({
      port: 0,
      richDemo: false,
      metadataStorePath: metaPath,
      mediaDir,
      mediaStoreOptions: {
        writeRateLimitMax: 3,
        writeRateLimitWindowMs: 60_000,
      },
    });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      for (let i = 0; i < 3; i += 1) {
        const res = await fetch(`${baseUrl}/api/markets/media`, {
          method: "POST",
          headers: { "content-type": "image/jpeg" },
          body: makeValidJpeg(i),
        });
        expect(res.status).toBe(200);
      }

      const blocked = await fetch(`${baseUrl}/api/markets/media`, {
        method: "POST",
        headers: { "content-type": "image/jpeg" },
        body: makeValidJpeg(99),
      });
      expect(blocked.status).toBe(429);
      const retryAfter = Number(blocked.headers.get("retry-after"));
      expect(Number.isFinite(retryAfter) && retryAfter >= 1).toBe(true);
    } finally {
      rt.stop();
      rmSync(mediaDir, { recursive: true, force: true });
      rmSync(metaPath, { force: true });
    }
  });

  test("6. Disk quota enforcement returns 507 Insufficient Storage (while dedup remains idempotent)", async () => {
    const { mediaDir, metaPath } = makeTempPaths("quota");
    const rt = startIndexerServer({
      port: 0,
      richDemo: false,
      metadataStorePath: metaPath,
      mediaDir,
      mediaStoreOptions: {
        maxDiskFiles: 2,
        writeRateLimitMax: 20,
      },
    });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const img1 = makeValidWebp(1);
      const img2 = makeValidWebp(2);
      const img3 = makeValidWebp(3);

      expect(
        (await fetch(`${baseUrl}/api/markets/media`, { method: "POST", body: img1 })).status
      ).toBe(200);
      expect(
        (await fetch(`${baseUrl}/api/markets/media`, { method: "POST", body: img2 })).status
      ).toBe(200);

      // Re-uploading img1 succeeds via idempotent deduplication without consuming quota
      const dedup = await fetch(`${baseUrl}/api/markets/media`, { method: "POST", body: img1 });
      expect(dedup.status).toBe(200);
      expect(((await dedup.json()) as { deduplicated: boolean }).deduplicated).toBe(true);

      // 3rd distinct image hits maxDiskFiles quota -> 507
      const full = await fetch(`${baseUrl}/api/markets/media`, { method: "POST", body: img3 });
      expect(full.status).toBe(507);
    } finally {
      rt.stop();
      rmSync(mediaDir, { recursive: true, force: true });
      rmSync(metaPath, { force: true });
    }
  });

  test("7. 7-Layer SSRF Defense Matrix blocks localhost, IMDS, userinfo, subdomain spoof, non-443 port, traversal & 302 redirects", async () => {
    const { mediaDir, metaPath } = makeTempPaths("ssrf");
    let fetchCalls = 0;
    let lastFetchInit: RequestInit | undefined;
    let mockMode: "ok-png" | "redirect-302" | "oversized" | "svg-spoof" = "ok-png";

    const mockFetch: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls += 1;
      lastFetchInit = init;
      if (mockMode === "redirect-302") {
        // Simulate real fetch({ redirect: "error" }) behavior AND test 3xx guard
        if (init?.redirect === "error") {
          throw new TypeError("redirect mode is set to error");
        }
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }
      if (mockMode === "oversized") {
        return new Response(makeValidPng(64, 64, 530_000), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      if (mockMode === "svg-spoof") {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response(makeValidPng(160, 160), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as typeof fetch;

    const rt = startIndexerServer({
      port: 0,
      richDemo: false,
      metadataStorePath: metaPath,
      mediaDir,
      mediaStoreOptions: {
        writeRateLimitMax: 50,
        fetchFn: mockFetch,
      },
    });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const ssrfUrls = [
        "http://127.0.0.1:4000/api/health",
        "https://127.0.0.1/wikipedia/commons/a.png",
        "https://localhost/wikipedia/commons/a.png",
        "https://[::1]/wikipedia/commons/a.png",
        "http://169.254.169.254/latest/meta-data/",
        "https://169.254.169.254/wikipedia/commons/a.png",
        "https://upload.wikimedia.org@169.254.169.254/wikipedia/commons/a.png",
        "https://user:pass@upload.wikimedia.org/wikipedia/commons/a.png",
        "https://@upload.wikimedia.org/wikipedia/commons/a.png",
        "https://upload.wikimedia.org.evil.com/wikipedia/commons/a.png",
        "https://evil-upload.wikimedia.org/wikipedia/commons/a.png",
        "https://upload.wikimedia.org:8443/wikipedia/commons/a.png",
        "https://upload.wikimedia.org:80/wikipedia/commons/a.png",
        "http://upload.wikimedia.org/wikipedia/commons/a.png",
        "https://upload.wikimedia.org/wikipedia/commons/../../etc/passwd",
        "https://upload.wikimedia.org/wikipedia/commons/a/%2e%2e/b.png",
        "https://upload.wikimedia.org/wikipedia/en/a.png",
        "https://upload.wikimedia.org/wikipedia/commons/a.png?redirect=http://127.0.0.1",
        "https://upload.wikimedia.org/wikipedia/commons/a.png#frag",
        "file:///etc/passwd",
      ];

      for (const badUrl of ssrfUrls) {
        expect(validateWikimediaImportUrl(badUrl).ok).toBe(false);
        const res = await fetch(`${baseUrl}/api/markets/media/import`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: badUrl }),
        });
        expect(res.status).toBe(400);
      }
      // Zero outbound network calls made for any SSRF attempt!
      expect(fetchCalls).toBe(0);

      const validUrl =
        "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Solana_example.png/320px-Solana_example.png";

      // 302 redirect to IMDS blocked (redirect: "error")
      mockMode = "redirect-302";
      const redirRes = await fetch(`${baseUrl}/api/markets/media/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: validUrl }),
      });
      expect(redirRes.status).toBeGreaterThanOrEqual(400);
      expect(lastFetchInit?.redirect).toBe("error");

      // Upstream > 512 KB blocked with 413
      mockMode = "oversized";
      const overRes = await fetch(`${baseUrl}/api/markets/media/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: validUrl }),
      });
      expect(overRes.status).toBe(413);

      // Upstream SVG spoof blocked with 415
      mockMode = "svg-spoof";
      const svgRes = await fetch(`${baseUrl}/api/markets/media/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: validUrl }),
      });
      expect(svgRes.status).toBe(415);

      // Valid Wikimedia PNG import stores locally under /api/markets/media/<sha256>.png and strips HTML from attribution
      mockMode = "ok-png";
      const okRes = await fetch(`${baseUrl}/api/markets/media/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: validUrl,
          attribution: '<a href="https://evil.com">Alice</a> · CC BY 4.0',
        }),
      });
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as {
        ok: boolean;
        sha256: string;
        url: string;
        mimeType: string;
        attribution?: string;
      };
      expect(okJson.ok).toBe(true);
      expect(okJson.url).toMatch(/^\/api\/markets\/media\/[0-9a-f]{64}\.png$/);
      expect(okJson.mimeType).toBe("image/png");
      expect(okJson.attribution).toBe("Alice · CC BY 4.0");
      expect(okJson.attribution?.includes("<")).toBe(false);

      // Imported image is immediately served locally without ever hotlinking Wikimedia
      const localGet = await fetch(`${baseUrl}${okJson.url}`);
      expect(localGet.status).toBe(200);
      expect(localGet.headers.get("content-type")).toBe("image/png");
    } finally {
      rt.stop();
      rmSync(mediaDir, { recursive: true, force: true });
      rmSync(metaPath, { force: true });
    }
  });

  test("8. Wikimedia Commons search filters licenses/MIME/dims, strips HTML, sends User-Agent, and caches for 5 min", async () => {
    const { mediaDir, metaPath } = makeTempPaths("search");
    let upstreamHits = 0;
    let capturedUserAgent = "";

    const mockPages = [
      // VALID: CC BY-SA 4.0 JPEG with HTML in Artist & ObjectName
      {
        title: "File:Federal_Reserve_Building.jpg",
        imageinfo: [
          {
            mime: "image/jpeg",
            width: 800,
            height: 600,
            thumburl:
              "https://upload.wikimedia.org/wikipedia/commons/thumb/1/12/Federal_Reserve_Building.jpg/320px-Federal_Reserve_Building.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Federal_Reserve_Building.jpg",
            extmetadata: {
              LicenseShortName: { value: "CC BY-SA 4.0" },
              Artist: { value: '<a href="//commons.wikimedia.org/wiki/User:FedPhoto">Jane &amp; Doe</a><script>x</script>' },
              ObjectName: { value: "<b>Eccles Building</b>" },
            },
          },
        ],
      },
      // VALID: Public domain PNG via thumb.wikimedia.org with Wikimedia utm_source query params
      {
        title: "File:Gold_Bullion.png",
        imageinfo: [
          {
            mime: "image/png",
            width: 512,
            height: 512,
            thumburl:
              "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/Gold_Bullion.png/320px-Gold_Bullion.png?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail",
            extmetadata: {
              LicenseShortName: { value: "Public domain" },
              Artist: { value: "US Mint" },
            },
          },
        ],
      },
      // REJECTED: Non-Commercial CC-BY-NC 4.0
      {
        title: "File:NC_Photo.jpg",
        imageinfo: [
          {
            mime: "image/jpeg",
            width: 800,
            height: 600,
            thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/2/22/NC.jpg/320px-NC.jpg",
            extmetadata: { LicenseShortName: { value: "CC BY-NC 4.0" } },
          },
        ],
      },
      // REJECTED: Fair use
      {
        title: "File:FairUse.png",
        imageinfo: [
          {
            mime: "image/png",
            width: 400,
            height: 400,
            thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/3/33/FU.png/320px-FU.png",
            extmetadata: { LicenseShortName: { value: "Fair use" } },
          },
        ],
      },
      // REJECTED: SVG MIME
      {
        title: "File:Vector.svg",
        imageinfo: [
          {
            mime: "image/svg+xml",
            width: 400,
            height: 400,
            thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/4/44/V.svg/320px-V.svg.png",
            extmetadata: { LicenseShortName: { value: "CC0" } },
          },
        ],
      },
      // REJECTED: Too small (32x32 < 64x64)
      {
        title: "File:Tiny.png",
        imageinfo: [
          {
            mime: "image/png",
            width: 32,
            height: 32,
            thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/5/55/Tiny.png/320px-Tiny.png",
            extmetadata: { LicenseShortName: { value: "CC0" } },
          },
        ],
      },
      // REJECTED: Non-Wikimedia thumb URL
      {
        title: "File:EvilHost.jpg",
        imageinfo: [
          {
            mime: "image/jpeg",
            width: 500,
            height: 500,
            thumburl: "https://evil.example.com/wikipedia/commons/a.jpg",
            extmetadata: { LicenseShortName: { value: "CC0" } },
          },
        ],
      },
    ];

    // Direct filter unit check
    const filteredDirect = filterWikimediaSearchPages(mockPages, 8);
    expect(filteredDirect.length).toBe(2);
    expect(filteredDirect[0]!.title).toBe("Eccles Building");
    expect(filteredDirect[0]!.attribution).not.toContain("<");
    expect(filteredDirect[0]!.attribution).toContain("Jane & Doe");
    expect(filteredDirect[1]!.license).toBe("Public domain");

    const mockFetch: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      upstreamHits += 1;
      const headers = new Headers(init?.headers);
      capturedUserAgent = headers.get("user-agent") ?? "";
      return new Response(JSON.stringify({ query: { pages: mockPages } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const rt = startIndexerServer({
      port: 0,
      richDemo: false,
      metadataStorePath: metaPath,
      mediaDir,
      mediaStoreOptions: { fetchFn: mockFetch },
    });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      // Query validation: too short / too long -> 400
      expect((await fetch(`${baseUrl}/api/markets/media/search?q=a`)).status).toBe(400);
      expect((await fetch(`${baseUrl}/api/markets/media/search?q=${"x".repeat(101)}`)).status).toBe(400);

      // 1st search hits Wikimedia with mandatory User-Agent
      const r1 = await fetch(`${baseUrl}/api/markets/media/search?q=federal%20reserve&limit=8`);
      expect(r1.status).toBe(200);
      const j1 = (await r1.json()) as {
        ok: boolean;
        cached: boolean;
        items: Array<{ title: string; attribution: string; thumbUrl: string }>;
      };
      expect(j1.ok).toBe(true);
      expect(j1.cached).toBe(false);
      expect(j1.items.length).toBe(2);
      expect(capturedUserAgent).toBe(WIKIMEDIA_USER_AGENT);
      expect(upstreamHits).toBe(1);

      // 2nd identical search served from 5-min in-memory cache
      const r2 = await fetch(`${baseUrl}/v1/markets/media/search?q=Federal%20Reserve&limit=8`);
      expect(r2.status).toBe(200);
      const j2 = (await r2.json()) as { ok: boolean; cached: boolean; items: unknown[] };
      expect(j2.cached).toBe(true);
      expect(j2.items.length).toBe(2);
      expect(upstreamHits).toBe(1);
    } finally {
      rt.stop();
      rmSync(mediaDir, { recursive: true, force: true });
      rmSync(metaPath, { force: true });
    }
  });

  test("9. Backwards-compatible #32770 SHA-256 hash + 4-hop imageUrl DTO propagation & XSS imageUrl rejection", async () => {
    const { mediaDir, metaPath } = makeTempPaths("compat");
    const rt = startIndexerServer({
      port: 0,
      richDemo: false,
      metadataStorePath: metaPath,
      mediaDir,
    });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const creatorKp = Keypair.fromSeed(new Uint8Array(32).fill(0x33));

      // 9a. Existing Devnet market #32770 (0x8002) WITHOUT image fields: SHA-256 MUST stay 100% byte-identical!
      const [mkt32770Pk] = deriveMarketPda(32770, rt.programId);
      const legacy32770: CommunityMarketMetadataV1 = {
        version: "MeridianMarketMetaV1",
        marketId: 32770,
        marketPubkey: mkt32770Pk.toBase58(),
        symbol: "SOL-250-JUN",
        title: "Will SOL close >= $250?",
        slug: "sol-250-jun",
        category: "Crypto",
        creatorPubkey: creatorKp.publicKey.toBase58(),
        createdAtTsS: 1_760_000_000,
      };
      const legacyWithUndefined: CommunityMarketMetadataV1 = {
        ...legacy32770,
        imageUrl: undefined,
        imageSha256: undefined,
        imageAttribution: undefined,
      };

      const sdkCanon = sdkCanonicalizeMetadata(legacy32770 as SdkCommunityMarketMetadataV1);
      const apiCanon = apiCanonicalizeMetadata(legacy32770);
      const undefCanon = apiCanonicalizeMetadata(legacyWithUndefined);
      const sanitizedCanon = apiCanonicalizeMetadata(sanitizeMetadataInput(legacy32770));
      expect(sdkCanon).toBe(apiCanon);
      expect(undefCanon).toBe(apiCanon);
      expect(sanitizedCanon).toBe(apiCanon);
      expect(apiCanon.includes("imageUrl")).toBe(false);
      expect(apiCanon.includes("imageSha256")).toBe(false);
      expect(apiCanon.includes("imageAttribution")).toBe(false);
      expect(sdkComputeMetadataHashHex(legacy32770 as SdkCommunityMarketMetadataV1)).toBe(
        apiComputeMetadataHashHex(legacy32770)
      );
      expect(apiComputeMetadataHashHex(legacyWithUndefined)).toBe(
        apiComputeMetadataHashHex(legacy32770)
      );

      // 9b. Upload a real PNG image, then register community market #0x8010 with { imageUrl, imageSha256, imageAttribution }
      const pngBytes = makeValidPng(64, 64);
      const upJson = (await (
        await fetch(`${baseUrl}/api/markets/media`, {
          method: "POST",
          headers: { "content-type": "image/png" },
          body: pngBytes,
        })
      ).json()) as { sha256: string; url: string };

      const mktId = 0x8010;
      const [mktPk] = deriveMarketPda(mktId, rt.programId);
      const [slabPk] = deriveSlabPda(mktId, rt.programId);
      const [vaultPk] = deriveMarketVaultPda(mktId, rt.programId);

      // 9c. XSS / external-URL / mismatch / control-char imageUrl validation rejections
      const badImageCases: Array<Partial<CommunityMarketMetadataV1>> = [
        { imageUrl: "javascript:alert(1)" },
        { imageUrl: "data:image/svg+xml,<svg onload=alert(1)>" },
        { imageUrl: "https://evil.com/tracker.png" },
        { imageUrl: "http://127.0.0.1:4000/api/markets/media/abc.png" },
        { imageUrl: "//evil.com/x.png" },
        { imageUrl: "/api/markets/media/../../etc/passwd" },
        { imageUrl: `${upJson.url}?x=1` },
        { imageUrl: `/api/markets/media/${upJson.sha256}.svg` },
        { imageUrl: upJson.url, imageSha256: "0".repeat(64) }, // mismatch
        { imageSha256: "not-hex" },
        { imageUrl: upJson.url, imageSha256: upJson.sha256, imageAttribution: "A".repeat(181) },
        { imageUrl: upJson.url, imageSha256: upJson.sha256, imageAttribution: "Line1\nLine2" },
      ];
      for (const badFields of badImageCases) {
        const res = validateCommunityMetadataShape({
          version: "MeridianMarketMetaV1",
          marketId: mktId,
          marketPubkey: mktPk.toBase58(),
          symbol: "IMG-MKT",
          title: "Community Market With Image",
          slug: "img-mkt",
          category: "Crypto",
          creatorPubkey: creatorKp.publicKey.toBase58(),
          createdAtTsS: 1_760_000_100,
          ...badFields,
        });
        expect(res.ok).toBe(false);
      }

      // HTTP endpoint also rejects XSS imageUrl with 400
      const xssHttpResp = await fetch(`${baseUrl}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          metadata: {
            version: "MeridianMarketMetaV1",
            marketId: mktId,
            marketPubkey: mktPk.toBase58(),
            symbol: "XSS-MKT",
            title: "XSS Test Market",
            slug: "xss-mkt",
            category: "Crypto",
            imageUrl: "javascript:alert(1)",
            creatorPubkey: creatorKp.publicKey.toBase58(),
            createdAtTsS: 1_760_000_100,
          },
        }),
      });
      expect(xssHttpResp.status).toBe(400);

      // 9d. Valid image metadata committed on-chain propagates across all 4 hops to /api/markets
      const validMeta: CommunityMarketMetadataV1 = {
        version: "MeridianMarketMetaV1",
        marketId: mktId,
        marketPubkey: mktPk.toBase58(),
        symbol: "SOL-IMG-MKT",
        title: "Community Market With Verified Image",
        slug: "sol-img-mkt",
        category: "Crypto",
        imageUrl: upJson.url,
        imageSha256: upJson.sha256,
        imageAttribution: "Meridian Creator · CC0",
        creatorPubkey: creatorKp.publicKey.toBase58(),
        createdAtTsS: 1_760_000_200,
      };
      const committedShaHex = apiComputeMetadataHashHex(validMeta);
      expect(sdkComputeMetadataHashHex(validMeta as SdkCommunityMarketMetadataV1)).toBe(
        committedShaHex
      );

      const rawMkt = new Uint8Array(MARKET_STATE_SIZE);
      const mv = new DataView(rawMkt.buffer);
      mv.setBigUint64(0x00, DISC_MARKET_STATE, true);
      mv.setUint16(0x08, mktId, true);
      mv.setUint8(0x0a, INSTRUMENT_BINARY_OUTCOME);
      mv.setUint8(0x0c, 1);
      mv.setUint8(0x0d, RESOLUTION_PARAMETRIC_PYTH);
      rawMkt.set(slabPk.toBytes(), 0x10);
      rawMkt.set(vaultPk.toBytes(), 0x30);
      mv.setUint32(0x70, 6, true);
      rawMkt.set(Buffer.from(committedShaHex, "hex"), 0x210);
      mv.setUint16(0x2b2, MICRO_FLAG_ISOLATED, true);
      rt.arena.upsertAccount(mktPk.toBytes(), rt.programId.toBytes(), 10_000_000n, false, true, rawMkt);

      const regResp = await fetch(`${baseUrl}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ metadata: validMeta }),
      });
      expect(regResp.status).toBe(200);
      const regJson = (await regResp.json()) as {
        ok: boolean;
        verifiedBy: string;
        market?: { imageUrl?: string; imageSha256?: string; imageAttribution?: string };
      };
      expect(regJson.ok).toBe(true);
      expect(regJson.verifiedBy).toBe("onchain_hash");
      expect(regJson.market?.imageUrl).toBe(upJson.url);
      expect(regJson.market?.imageSha256).toBe(upJson.sha256);
      expect(regJson.market?.imageAttribution).toBe("Meridian Creator · CC0");

      // Verify /api/markets DTO includes all 3 image fields
      const marketsList = (await (await fetch(`${baseUrl}/api/markets`)).json()) as Array<{
        marketId: number;
        imageUrl?: string;
        imageSha256?: string;
        imageAttribution?: string;
      }>;
      const found = marketsList.find((m) => m.marketId === mktId);
      expect(found?.imageUrl).toBe(upJson.url);
      expect(found?.imageSha256).toBe(upJson.sha256);
      expect(found?.imageAttribution).toBe("Meridian Creator · CC0");
    } finally {
      rt.stop();
      rmSync(mediaDir, { recursive: true, force: true });
      rmSync(metaPath, { force: true });
    }
  });
});
