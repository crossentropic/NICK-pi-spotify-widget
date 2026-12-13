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
 * Fetches synced lyrics from LRCLIB for the given playback snapshot.
 * Deduplicates in-flight requests and caches results (including negative results).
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
      const params = new URLSearchParams({
        track_name: snapshot.track,
        artist_name: snapshot.artist,
      });
      if (snapshot.album) {
        params.set("album_name", snapshot.album);
      }
      if (typeof snapshot.durationMs === "number" && snapshot.durationMs > 0) {
        params.set("duration", String(Math.round(snapshot.durationMs / 1000)));
      }

      const url = `${LRCLIB_BASE_URL}?${params.toString()}`;
      const res = await fetchFn(url, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(LYRICS_FETCH_TIMEOUT_MS),
      });

      if (!res.ok) {
        lyricsCache.set(key, null);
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
      return null;
    } finally {
      inFlightFetches.delete(key);
    }
  })();

  inFlightFetches.set(key, promise);
  return promise;
}
