import type { PlaybackSnapshot } from "./playback-snapshot.ts";

export const LRCLIB_BASE_URL = "https://lrclib.net/api/get";
export const LYRICS_FETCH_TIMEOUT_MS = 3_000;
export const USER_AGENT = "pi-spotify-widget/0.1.27 (https://github.com/crossentropic/NICK-pi-spotify-widget)";

export interface LyricLine {
  timeMs: number;
  text: string;
}

const lyricsCache = new Map<string, LyricLine[] | null>();
const inFlightFetches = new Map<string, Promise<LyricLine[] | null>>();

/**
 * Computes a unique cache key for a track's lyrics.
 */
export function getLyricsCacheKey(snapshot: PlaybackSnapshot): string {
  if (snapshot.trackId) {
    return `id:${snapshot.trackId}`;
  }
  const track = snapshot.track.toLowerCase().trim();
  const artist = snapshot.artist.toLowerCase().trim();
  const durSec = snapshot.durationMs ? Math.round(snapshot.durationMs / 1000) : 0;
  return `meta:${track}:${artist}:${durSec}`;
}

export function getCachedLyrics(key: string): LyricLine[] | null | undefined {
  return lyricsCache.get(key);
}

export function hasCachedLyrics(key: string): boolean {
  return lyricsCache.has(key);
}

export function clearLyricsCache(): void {
  lyricsCache.clear();
  inFlightFetches.clear();
}

/**
 * Parses standard .lrc format lyrics with timestamps [mm:ss.xx] or [mm:ss.xxx]
 * into a chronologically sorted array of LyricLine objects.
 */
export function parseLrc(raw: string): LyricLine[] {
  if (!raw) return [];
  const lines: LyricLine[] = [];
  const rawLines = raw.split(/\r?\n/);

  for (const rawLine of rawLines) {
    const match = rawLine.match(/^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$/);
    if (!match) continue;

    const min = parseInt(match[1]!, 10);
    const sec = parseInt(match[2]!, 10);
    let fracMs = 0;
    if (match[3]) {
      if (match[3].length === 1) fracMs = parseInt(match[3], 10) * 100;
      else if (match[3].length === 2) fracMs = parseInt(match[3], 10) * 10;
      else fracMs = parseInt(match[3].slice(0, 3), 10);
    }

    const timeMs = min * 60_000 + sec * 1_000 + fracMs;
    const text = match[4]?.trim() ?? "";
    lines.push({ timeMs, text });
  }

  return lines.sort((a, b) => a.timeMs - b.timeMs);
}

/**
 * Resolves the currently active lyric line(s) for a given playback position in milliseconds.
 * In 1-line mode, returns [currentLine] or [] during instrumental sections / before lyrics start.
 * In 2-line mode, returns [currentLine, nextLine] when available.
 */
export function getActiveLyricLines(
  lyrics: readonly LyricLine[] | null | undefined,
  progressMs: number | undefined,
  count = 1,
): string[] {
  if (!lyrics || lyrics.length === 0 || progressMs === undefined || count <= 0) {
    return [];
  }

  let activeIdx = -1;
  for (let i = 0; i < lyrics.length; i += 1) {
    if (lyrics[i]!.timeMs <= progressMs) {
      activeIdx = i;
    } else {
      break;
    }
  }

  if (activeIdx === -1) {
    return [];
  }

  const currentText = lyrics[activeIdx]!.text;
  if (!currentText) {
    // Silence / instrumental break indicated by empty timestamped line in .lrc
    return [];
  }

  if (count === 1) {
    return [currentText];
  }

  const result = [currentText];
  for (let i = activeIdx + 1; i < lyrics.length; i += 1) {
    if (lyrics[i]!.text) {
      result.push(lyrics[i]!.text);
      if (result.length >= count) break;
    }
  }
  return result;
}

/**
 * Strips common Spotify clutter from track titles (features, remaster info, edits)
 * for fallback lookup.
 */
export function stripTrackNoise(title: string): string {
  return title
    .replace(/\s*[\(\[](?:feat\.|ft\.)\s+[^\)\]]+[\)\]]/gi, "")
    .replace(/\s*-\s*(?:remaster(?:ed)?(?:\s+\d+)?|\d{4}\s+remaster|radio edit|single version)$/i, "")
    .trim();
}

/**
 * Fetches synced lyrics from LRCLIB for the given playback snapshot.
 * Uses a lean 2-step strategy:
 * 1. Fast path: query /api/get with raw track, artist, and duration (omitting album_name).
 * 2. Fallback (only on 404): query /api/get with stripped title and untouched artist without duration.
 * Deduplicates in-flight requests and caches results (including confirmed 404s).
 */
export async function loadLyrics(
  snapshot: PlaybackSnapshot,
  fetchFn: typeof fetch = fetch,
): Promise<LyricLine[] | null> {
  if (!snapshot.track || !snapshot.artist) return null;

  const key = getLyricsCacheKey(snapshot);
  if (lyricsCache.has(key)) {
    return lyricsCache.get(key)!;
  }

  const inFlight = inFlightFetches.get(key);
  if (inFlight) return inFlight;

  const promise = (async () => {
    try {
      const durationSec = typeof snapshot.durationMs === "number" && snapshot.durationMs > 0
        ? Math.round(snapshot.durationMs / 1000)
        : undefined;

      const fetchApiGet = async (track: string, artist: string, dur?: number) => {
        const params = new URLSearchParams({
          track_name: track,
          artist_name: artist,
        });
        if (dur !== undefined) {
          params.set("duration", String(dur));
        }
        return fetchFn(`${LRCLIB_BASE_URL}?${params.toString()}`, {
          headers: { "User-Agent": USER_AGENT },
          signal: AbortSignal.timeout(LYRICS_FETCH_TIMEOUT_MS),
        });
      };

      // Step 1: Fast path — exact track + untouched artist + duration (no album_name)
      let res = await fetchApiGet(snapshot.track, snapshot.artist, durationSec);

      // Step 2: Fallback — only if Step 1 returned 404
      if (res.status === 404) {
        if (typeof res.text === "function") {
          await res.text().catch(() => {});
        }
        const cleanTitle = stripTrackNoise(snapshot.track);
        // Only retry if title was cleaned or if we had a duration constraint to drop
        if (cleanTitle !== snapshot.track || durationSec !== undefined) {
          res = await fetchApiGet(cleanTitle, snapshot.artist);
        }
      }

      if (!res.ok) {
        if (typeof res.text === "function") {
          await res.text().catch(() => {});
        }
        // Only negative-cache on confirmed 404, never on transient 5xx, 429, or network errors
        if (res.status === 404) {
          lyricsCache.set(key, null);
        }
        return null;
      }

      const data = await res.json() as { syncedLyrics?: string; instrumental?: boolean };
      if (data.instrumental || !data.syncedLyrics) {
        lyricsCache.set(key, null);
        return null;
      }

      const parsed = parseLrc(data.syncedLyrics);
      const lines = parsed.length > 0 ? parsed : null;
      lyricsCache.set(key, lines);
      return lines;
    } catch {
      // Don't negative-cache network errors or timeouts so subsequent polls can retry
      return null;
    } finally {
      inFlightFetches.delete(key);
    }
  })();

  inFlightFetches.set(key, promise);
  return promise;
}
