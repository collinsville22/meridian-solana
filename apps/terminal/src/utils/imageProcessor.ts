/**
 * Lazy-only client-side Canvas 2D market image processor (`256x256` square center-crop).
 *
 * Security & performance invariants:
 * - Imported ONLY inside lazy-loaded `CreateMarketStudio` (0 B in `index.js`).
 * - Pure Canvas 2D (`0%` idle CPU, zero WebGL, strips all EXIF/GPS/XMP metadata).
 * - Rejects files > 10 MB before decode and decompression bombs (> 8192px or > 32 MP).
 * - Always calls `URL.revokeObjectURL` in `finally`.
 */

export type ProcessedImageMimeType = "image/webp" | "image/png" | "image/jpeg";

export interface ProcessedMarketImage {
  readonly blob: Blob;
  readonly mimeType: ProcessedImageMimeType;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
}

export const ALLOWED_UPLOAD_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

export const MAX_UPLOAD_INPUT_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_UPLOAD_DIMENSION_PX = 8_192;
export const MAX_UPLOAD_PIXELS = 32_000_000; // 32 MP decompression-bomb guard
export const MARKET_IMAGE_SIZE_PX = 256;
export const MAX_PROCESSED_IMAGE_BYTES = 128 * 1024; // 128 KB

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: ProcessedImageMimeType,
  quality?: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

function loadImageElement(objectUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image file. Choose a valid PNG, JPEG, or WebP."));
    img.src = objectUrl;
  });
}

export async function processMarketImage(file: File | Blob): Promise<ProcessedMarketImage> {
  if (file.size <= 0) {
    throw new Error("Selected image file is empty.");
  }
  if (file.size > MAX_UPLOAD_INPUT_BYTES) {
    throw new Error("Image file exceeds the 10 MB upload limit.");
  }
  if (file.type && !ALLOWED_UPLOAD_MIME_TYPES.has(file.type.toLowerCase())) {
    throw new Error("Only PNG, JPEG, and WebP images are supported.");
  }
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new Error("Image processing requires a browser environment.");
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(objectUrl);
    const width = img.naturalWidth;
    const height = img.naturalHeight;

    if (width <= 0 || height <= 0) {
      throw new Error("Image has invalid dimensions.");
    }
    if (width > MAX_UPLOAD_DIMENSION_PX || height > MAX_UPLOAD_DIMENSION_PX) {
      throw new Error("Image dimensions exceed the 8192px maximum.");
    }
    if (width * height > MAX_UPLOAD_PIXELS) {
      throw new Error("Image exceeds the 32 megapixel limit.");
    }

    const side = Math.min(width, height);
    const sx = Math.floor((width - side) / 2);
    const sy = Math.floor((height - side) / 2);

    const canvas = document.createElement("canvas");
    canvas.width = MARKET_IMAGE_SIZE_PX;
    canvas.height = MARKET_IMAGE_SIZE_PX;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Browser 2D canvas context is unavailable.");
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, MARKET_IMAGE_SIZE_PX, MARKET_IMAGE_SIZE_PX);
    ctx.drawImage(img, sx, sy, side, side, 0, 0, MARKET_IMAGE_SIZE_PX, MARKET_IMAGE_SIZE_PX);

    // Prefer WebP (`0.84` -> `0.72` -> `0.58`) when browser supports WebP encoding.
    for (const q of [0.84, 0.72, 0.58]) {
      const webp = await canvasToBlob(canvas, "image/webp", q);
      if (webp && webp.type === "image/webp" && webp.size > 0 && webp.size <= MAX_PROCESSED_IMAGE_BYTES) {
        return {
          blob: webp,
          mimeType: "image/webp",
          bytes: webp.size,
          width: MARKET_IMAGE_SIZE_PX,
          height: MARKET_IMAGE_SIZE_PX,
        };
      }
      if (!webp || webp.type !== "image/webp") {
        break;
      }
    }

    // PNG fallback (preserves transparency when WebP encode is unavailable).
    const png = await canvasToBlob(canvas, "image/png");
    if (png && png.type === "image/png" && png.size > 0 && png.size <= MAX_PROCESSED_IMAGE_BYTES) {
      return {
        blob: png,
        mimeType: "image/png",
        bytes: png.size,
        width: MARKET_IMAGE_SIZE_PX,
        height: MARKET_IMAGE_SIZE_PX,
      };
    }

    // JPEG fallback (`0.85` -> `0.72` -> `0.58`) when PNG exceeds 128 KB.
    for (const q of [0.85, 0.72, 0.58]) {
      const jpeg = await canvasToBlob(canvas, "image/jpeg", q);
      if (jpeg && jpeg.size > 0 && jpeg.size <= MAX_PROCESSED_IMAGE_BYTES) {
        return {
          blob: jpeg,
          mimeType: "image/jpeg",
          bytes: jpeg.size,
          width: MARKET_IMAGE_SIZE_PX,
          height: MARKET_IMAGE_SIZE_PX,
        };
      }
    }

    throw new Error("Processed image exceeds the 128 KB size limit. Try a simpler image.");
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
