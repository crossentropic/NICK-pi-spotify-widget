import jpeg from "jpeg-js";
import { getCapabilities } from "@earendil-works/pi-tui";
import { isValidSpotifyArtworkUrl } from "./playback-snapshot.ts";

const MAX_COVER_BYTES = 2 * 1024 * 1024;
const COVER_FETCH_TIMEOUT_MS = 3_000;

export interface RgbPixel {
  r: number;
  g: number;
  b: number;
}

export interface DecodedImage {
  width: number;
  height: number;
  data: Uint8Array | Buffer;
}

export const DEFAULT_ART_SIZE = 8; // 8x8 pixels = 8 columns wide x 4 lines tall
const MAX_CACHE_SIZE = 30;

// In-memory cache of rendered ANSI lines keyed by image URL
const artCache = new Map<string, string[]>();
// In-flight fetch promises to prevent redundant network calls
const inFlightFetches = new Map<string, Promise<string[] | null>>();

/**
 * Decodes a JPEG buffer into raw RGBA pixel data using jpeg-js.
 */
export function decodeJpeg(buffer: Uint8Array | Buffer): DecodedImage | null {
  try {
    const decoded = jpeg.decode(buffer, { useTArray: true });
    if (!decoded || !decoded.width || !decoded.height || !decoded.data) return null;
    return {
      width: decoded.width,
      height: decoded.height,
      data: decoded.data,
    };
  } catch {
    return null;
  }
}

// Precomputed sRGB <-> Linear lookup tables for zero-cost gamma conversion
const SRGB_TO_LINEAR = new Float32Array(256);
const LINEAR_TO_SRGB = new Uint8Array(4096);

for (let i = 0; i < 256; i += 1) {
  const v = i / 255;
  SRGB_TO_LINEAR[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}
for (let i = 0; i < 4096; i += 1) {
  const v = i / 4095;
  const s = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  LINEAR_TO_SRGB[i] = Math.max(0, Math.min(255, Math.round(s * 255)));
}

function linearToSrgbFast(linearVal: number): number {
  const clamped = Math.max(0, Math.min(1, linearVal));
  return LINEAR_TO_SRGB[Math.round(clamped * 4095)] ?? 0;
}

/**
 * Downsamples an RGBA image to a targetWidth x targetHeight grid of RGB pixels.
 * Uses linear-space gamma correction to prevent dark mud / color distortion,
 * center-weighted Gaussian falloff to preserve crisp salient features without aliasing,
 * and micro-contrast + saturation expansion to pop on dark terminal micro-displays.
 */
export function downsampleRgba(
  source: DecodedImage,
  targetWidth = DEFAULT_ART_SIZE,
  targetHeight = DEFAULT_ART_SIZE,
): RgbPixel[] {
  const { width, height, data } = source;
  const result: RgbPixel[] = [];

  const contrastBoost = 1.18;
  const saturationBoost = 1.20;

  for (let ty = 0; ty < targetHeight; ty += 1) {
    const y0 = Math.floor((ty * height) / targetHeight);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * height) / targetHeight));
    const cy = (y0 + y1 - 1) / 2;
    const ry = Math.max(1, (y1 - y0) / 2);

    for (let tx = 0; tx < targetWidth; tx += 1) {
      const x0 = Math.floor((tx * width) / targetWidth);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * width) / targetWidth));
      const cx = (x0 + x1 - 1) / 2;
      const rx = Math.max(1, (x1 - x0) / 2);

      let rLinSum = 0;
      let gLinSum = 0;
      let bLinSum = 0;
      let weightSum = 0;

      for (let y = y0; y < y1; y += 1) {
        const dy = (y - cy) / ry;
        const dy2 = dy * dy;
        for (let x = x0; x < x1; x += 1) {
          const dx = (x - cx) / rx;
          const weight = Math.exp(-1.8 * (dx * dx + dy2));
          const idx = (y * width + x) * 4;

          rLinSum += (SRGB_TO_LINEAR[data[idx] ?? 0] ?? 0) * weight;
          gLinSum += (SRGB_TO_LINEAR[data[idx + 1] ?? 0] ?? 0) * weight;
          bLinSum += (SRGB_TO_LINEAR[data[idx + 2] ?? 0] ?? 0) * weight;
          weightSum += weight;
        }
      }

      const invWeight = 1 / Math.max(1e-5, weightSum);
      let r = linearToSrgbFast(rLinSum * invWeight) / 255;
      let g = linearToSrgbFast(gLinSum * invWeight) / 255;
      let b = linearToSrgbFast(bLinSum * invWeight) / 255;

      // 1. Midtone contrast expansion around 0.5
      r = (r - 0.5) * contrastBoost + 0.5;
      g = (g - 0.5) * contrastBoost + 0.5;
      b = (b - 0.5) * contrastBoost + 0.5;

      // 2. Perceptual saturation boost (Rec. 709 luminance)
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = lum + (r - lum) * saturationBoost;
      g = lum + (g - lum) * saturationBoost;
      b = lum + (b - lum) * saturationBoost;

      result.push({
        r: Math.max(0, Math.min(255, Math.round(r * 255))),
        g: Math.max(0, Math.min(255, Math.round(g * 255))),
        b: Math.max(0, Math.min(255, Math.round(b * 255))),
      });
    }
  }

  return result;
}

/**
 * Converts a grid of RGB pixels into terminal lines using Unicode half-blocks (▀).
 * Each character cell renders 2 vertical pixels: top half = foreground, bottom half = background.
 * For an 8x8 grid, this produces 4 lines of 8 character cells each.
 */
export function rgbToHalfBlockLines(
  pixels: RgbPixel[],
  targetWidth = DEFAULT_ART_SIZE,
  targetHeight = DEFAULT_ART_SIZE,
): string[] {
  const lines: string[] = [];

  for (let y = 0; y < targetHeight; y += 2) {
    let line = "";
    for (let x = 0; x < targetWidth; x += 1) {
      const top = pixels[y * targetWidth + x] ?? { r: 0, g: 0, b: 0 };
      const bot = pixels[(y + 1) * targetWidth + x] ?? { r: 0, g: 0, b: 0 };
      line += `\x1b[38;2;${top.r};${top.g};${top.b};48;2;${bot.r};${bot.g};${bot.b}m▀\x1b[0m`;
    }
    lines.push(line);
  }

  return lines;
}

export function encodeKittyRgba(
  data: Uint8Array | Buffer,
  widthPx: number,
  heightPx: number,
  columns: number,
): string {
  const base64 = Buffer.from(data).toString("base64");
  const CHUNK_SIZE = 4096;
  const params = [`a=T`, `f=32`, `s=${widthPx}`, `v=${heightPx}`, `c=${columns}`, `C=1`, `q=2`];
  if (base64.length <= CHUNK_SIZE) {
    return `\x1b_G${params.join(",")};${base64}\x1b\\`;
  }
  const chunks: string[] = [];
  let offset = 0;
  let isFirst = true;
  while (offset < base64.length) {
    const chunk = base64.slice(offset, offset + CHUNK_SIZE);
    const isLast = offset + CHUNK_SIZE >= base64.length;
    if (isFirst) {
      chunks.push(`\x1b_G${params.join(",")},m=1;${chunk}\x1b\\`);
      isFirst = false;
    } else if (isLast) {
      chunks.push(`\x1b_Gm=0;${chunk}\x1b\\`);
    } else {
      chunks.push(`\x1b_Gm=1;${chunk}\x1b\\`);
    }
    offset += CHUNK_SIZE;
  }
  return chunks.join("");
}

export function encodeIterm2Jpeg(buffer: Uint8Array | Buffer, columns: number): string {
  const base64 = Buffer.from(buffer).toString("base64");
  return `\x1b]1337;File=inline=1;width=${columns};height=auto;preserveAspectRatio=1:${base64}\x07`;
}

/**
 * Renders an unpixelated high-resolution album cover using native terminal graphics
 * protocols (Kitty or iTerm2) when supported by the terminal.
 * If the terminal does not support graphics protocols, smoothly falls back to
 * pixelated half-blocks so content is never lost.
 */
export function renderUnpixelatedCoverArt(
  buffer: Uint8Array | Buffer,
  targetCols = DEFAULT_ART_SIZE,
): string[] | null {
  let caps;
  try {
    caps = getCapabilities?.();
  } catch {
    caps = null;
  }
  if (!caps?.images) {
    return renderCoverArtFromJpeg(buffer, targetCols);
  }

  const numRows = Math.ceil(targetCols / 2);
  const decoded = decodeJpeg(buffer);
  if (!decoded) return renderCoverArtFromJpeg(buffer, targetCols);

  if (caps.images === "kitty") {
    const sequence = encodeKittyRgba(decoded.data, decoded.width, decoded.height, targetCols);
    const lines: string[] = [];
    lines.push(sequence + " ".repeat(targetCols));
    for (let i = 1; i < numRows; i++) {
      lines.push(" ".repeat(targetCols));
    }
    return lines;
  }

  if (caps.images === "iterm2") {
    const sequence = encodeIterm2Jpeg(buffer, targetCols);
    const lines: string[] = [];
    lines.push(sequence + " ".repeat(targetCols));
    for (let i = 1; i < numRows; i++) {
      lines.push(" ".repeat(targetCols));
    }
    return lines;
  }

  return renderCoverArtFromJpeg(buffer, targetCols);
}

/**
 * Decodes a JPEG buffer and renders it into pixelated half-block ANSI lines.
 */
export function renderCoverArtFromJpeg(
  buffer: Uint8Array | Buffer,
  targetSize = DEFAULT_ART_SIZE,
): string[] | null {
  const decoded = decodeJpeg(buffer);
  if (!decoded) return null;
  const downsampled = downsampleRgba(decoded, targetSize, targetSize);
  return rgbToHalfBlockLines(downsampled, targetSize, targetSize);
}

/**
 * Renders a placeholder square box (e.g. while loading or if no art exists).
 * Takes up the same column/row space as an 8x8 pixel art block (8 chars wide x 4 lines tall).
 */
export function renderPlaceholderArt(targetSize = DEFAULT_ART_SIZE): string[] {
  const numLines = Math.ceil(targetSize / 2);
  const width = targetSize;
  const innerWidth = Math.max(0, width - 2);

  if (numLines <= 2) {
    return [
      `┌${"─".repeat(innerWidth)}┐`,
      `└${"─".repeat(innerWidth)}┘`,
    ];
  }

  const lines: string[] = [];
  lines.push(`┌${"─".repeat(innerWidth)}┐`);
  for (let i = 1; i < numLines - 1; i += 1) {
    if (i === Math.floor(numLines / 2)) {
      const leftPad = Math.floor((innerWidth - 1) / 2);
      const rightPad = Math.max(0, innerWidth - 1 - leftPad);
      lines.push(`│${" ".repeat(leftPad)}♫${" ".repeat(rightPad)}│`);
    } else {
      lines.push(`│${" ".repeat(innerWidth)}│`);
    }
  }
  lines.push(`└${"─".repeat(innerWidth)}┘`);
  return lines;
}

function cacheKey(url: string, size: number, pixelated = true): string {
  return `${url}::${size}::${pixelated ? "pix" : "unpix"}`;
}

/**
 * Synchronous cache lookup for cover art.
 * Used on the 1-second display extrapolation tick to avoid any overhead.
 */
export function getCachedCoverArt(
  url: string | undefined,
  targetSize = DEFAULT_ART_SIZE,
  pixelated = true,
): string[] | undefined {
  if (!url) return undefined;
  return artCache.get(cacheKey(url, targetSize, pixelated));
}

/**
 * Returns true if cover art for this URL and resolution is already cached.
 */
export function hasCachedCoverArt(
  url: string | undefined,
  targetSize = DEFAULT_ART_SIZE,
  pixelated = true,
): boolean {
  if (!url) return false;
  return artCache.has(cacheKey(url, targetSize, pixelated));
}

/**
 * Fetches, decodes, and caches cover art for a given URL asynchronously.
 * Deduplicates in-flight fetches so multiple poll ticks don't re-download.
 */
export async function loadCoverArt(
  url: string,
  targetSize = DEFAULT_ART_SIZE,
  fetchFn: typeof fetch = fetch,
  pixelated = true,
): Promise<string[] | null> {
  if (!isValidSpotifyArtworkUrl(url)) return null;

  const key = cacheKey(url, targetSize, pixelated);
  const cached = artCache.get(key);
  if (cached) return cached;

  const inFlight = inFlightFetches.get(key);
  if (inFlight) return inFlight;

  const fetchPromise = (async () => {
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(COVER_FETCH_TIMEOUT_MS) });
      if (!res.ok) return null;
      const contentLen = Number(res.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLen) && contentLen > MAX_COVER_BYTES) return null;
      const arrayBuf = await res.arrayBuffer();
      if (arrayBuf.byteLength > MAX_COVER_BYTES) return null;
      const buffer = Buffer.from(arrayBuf);
      const lines = pixelated
        ? renderCoverArtFromJpeg(buffer, targetSize)
        : renderUnpixelatedCoverArt(buffer, targetSize);
      if (lines) {
        artCache.set(key, lines);
        // Evict oldest if cache exceeds max size
        if (artCache.size > MAX_CACHE_SIZE) {
          const oldestKey = artCache.keys().next().value;
          if (oldestKey !== undefined) artCache.delete(oldestKey);
        }
        return lines;
      }
      return null;
    } catch {
      return null;
    } finally {
      inFlightFetches.delete(key);
    }
  })();

  inFlightFetches.set(key, fetchPromise);
  return fetchPromise;
}

export function clearCoverArtCache(): void {
  artCache.clear();
  inFlightFetches.clear();
}

export const __testing = {
  artCache,
  decodeJpeg,
  downsampleRgba,
  inFlightFetches,
  rgbToHalfBlockLines,
};
