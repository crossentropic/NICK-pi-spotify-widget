import jpeg from "jpeg-js";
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

/**
 * Downsamples an RGBA image to a targetWidth x targetHeight grid of RGB pixels
 * using box area-averaging.
 */
export function downsampleRgba(
  source: DecodedImage,
  targetWidth = DEFAULT_ART_SIZE,
  targetHeight = DEFAULT_ART_SIZE,
): RgbPixel[] {
  const { width, height, data } = source;
  const result: RgbPixel[] = [];

  for (let ty = 0; ty < targetHeight; ty += 1) {
    const yStart = Math.floor((ty * height) / targetHeight);
    const yEnd = Math.max(yStart + 1, Math.floor(((ty + 1) * height) / targetHeight));

    for (let tx = 0; tx < targetWidth; tx += 1) {
      const xStart = Math.floor((tx * width) / targetWidth);
      const xEnd = Math.max(xStart + 1, Math.floor(((tx + 1) * width) / targetWidth));

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let count = 0;

      for (let y = yStart; y < yEnd; y += 1) {
        for (let x = xStart; x < xEnd; x += 1) {
          const idx = (y * width + x) * 4;
          rSum += data[idx] ?? 0;
          gSum += data[idx + 1] ?? 0;
          bSum += data[idx + 2] ?? 0;
          count += 1;
        }
      }

      result.push({
        r: Math.round(rSum / Math.max(1, count)),
        g: Math.round(gSum / Math.max(1, count)),
        b: Math.round(bSum / Math.max(1, count)),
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

/**
 * Synchronous cache lookup for cover art.
 * Used on the 1-second display extrapolation tick to avoid any overhead.
 */
export function getCachedCoverArt(url: string | undefined): string[] | undefined {
  if (!url) return undefined;
  return artCache.get(url);
}

/**
 * Returns true if cover art for this URL is already cached.
 */
export function hasCachedCoverArt(url: string | undefined): boolean {
  if (!url) return false;
  return artCache.has(url);
}

/**
 * Fetches, decodes, and caches cover art for a given URL asynchronously.
 * Deduplicates in-flight fetches so multiple poll ticks don't re-download.
 */
export async function loadCoverArt(
  url: string,
  targetSize = DEFAULT_ART_SIZE,
  fetchFn: typeof fetch = fetch,
): Promise<string[] | null> {
  if (!isValidSpotifyArtworkUrl(url)) return null;

  const cached = artCache.get(url);
  if (cached) return cached;

  const inFlight = inFlightFetches.get(url);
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
      const lines = renderCoverArtFromJpeg(buffer, targetSize);
      if (lines) {
        artCache.set(url, lines);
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
      inFlightFetches.delete(url);
    }
  })();

  inFlightFetches.set(url, fetchPromise);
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
