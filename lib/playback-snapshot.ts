export interface PlaybackSnapshot {
  track: string;
  artist: string;
  isPlaying: boolean;
  progressMs?: number;
  durationMs?: number;
  trackId?: string;
  spotifyUrl?: string;
  artistIds?: string[];
  album?: string;
  coverUrl?: string;
  coverHiresUrl?: string;
  fetchedAt: number;
}

interface SpotifyArtist {
  id?: string;
  name?: string;
}

interface SpotifyImage {
  url?: string;
  height?: number;
  width?: number;
}

interface SpotifyAlbum {
  id?: string;
  name?: string;
  images?: SpotifyImage[];
}

interface SpotifyShow {
  id?: string;
  name?: string;
  publisher?: string;
  images?: SpotifyImage[];
}

interface SpotifyTrackItem {
  id?: string;
  name?: string;
  duration_ms?: number;
  external_urls?: { spotify?: string };
  artists?: SpotifyArtist[];
  album?: SpotifyAlbum;
  show?: SpotifyShow;
  images?: SpotifyImage[];
}

export interface SpotifyCurrentlyPlayingRaw {
  is_playing?: boolean;
  progress_ms?: number;
  currently_playing_type?: string;
  item?: SpotifyTrackItem | null;
}

const ALLOWED_ARTWORK_HOSTS = new Set(["i.scdn.co", "mosaic.scdn.co"]);

/**
 * Strips ANSI/OSC/CSI terminal escape sequences, C0/C1 control characters,
 * and Unicode Bidi override characters from untrusted external track metadata.
 */
export function sanitizeTerminalText(input: string, maxLen = 200): string {
  return input
    .replace(/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g, "")
    .replace(/[\x00-\x1F\x7F-\x9F]/g, " ")
    .replace(/[\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Validates that an artwork URL is HTTPS and hosted on an official Spotify CDN.
 * Prevents SSRF against local/internal endpoints from untrusted metadata.
 */
export function isValidSpotifyArtworkUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    return ALLOWED_ARTWORK_HOSTS.has(parsed.hostname) || parsed.hostname.endsWith(".spotifycdn.com");
  } catch {
    return false;
  }
}

function selectCoverUrl(item: SpotifyTrackItem | null | undefined): string | undefined {
  if (!item) return undefined;
  const images = item.album?.images ?? item.images ?? item.show?.images;
  if (!Array.isArray(images) || images.length === 0) return undefined;
  const valid = images.filter(
    (img) => typeof img?.url === "string" && isValidSpotifyArtworkUrl(img.url.trim()),
  );
  if (valid.length === 0) return undefined;
  // Prefer smallest thumbnail (~64x64) for ultra-fast 10ms download and 3ms decode
  const sorted = [...valid].sort((a, b) => (a.width ?? 9999) - (b.width ?? 9999));
  return sorted[0]?.url?.trim();
}

function selectHiresCoverUrl(item: SpotifyTrackItem | null | undefined): string | undefined {
  if (!item) return undefined;
  const images = item.album?.images ?? item.images ?? item.show?.images;
  if (!Array.isArray(images) || images.length === 0) return undefined;
  const valid = images.filter(
    (img) => typeof img?.url === "string" && isValidSpotifyArtworkUrl(img.url.trim()),
  );
  if (valid.length === 0) return undefined;
  // Prefer medium size (~300x300) or largest for high-resolution unpixelated rendering
  const sorted = [...valid].sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  const medium = sorted.find((img) => (img.width ?? 0) <= 300);
  return (medium ?? sorted[0])?.url?.trim();
}

function artistNames(item: SpotifyTrackItem | null | undefined): string {
  if (Array.isArray(item?.artists) && item!.artists.length > 0) {
    const artists = item!.artists
      .map((artist) => (typeof artist?.name === "string" ? sanitizeTerminalText(artist.name) : ""))
      .filter(Boolean);
    if (artists.length > 0) return artists.join(", ");
  }
  // Fallback for podcasts/episodes
  if (typeof item?.show?.name === "string") {
    const showName = sanitizeTerminalText(item.show.name);
    if (showName) return showName;
  }
  return "Unknown artist";
}

function artistIds(item: SpotifyTrackItem | null | undefined): string[] {
  if (!Array.isArray(item?.artists)) return [];
  return item.artists
    .map((artist) => (typeof artist?.id === "string" ? artist.id.trim() : ""))
    .filter(Boolean);
}

export function toPlaybackSnapshot(
  raw: SpotifyCurrentlyPlayingRaw | null | undefined,
  fetchedAt = Date.now(),
): PlaybackSnapshot | null {
  if (!raw?.item) return null;

  const track = typeof raw.item.name === "string" ? sanitizeTerminalText(raw.item.name) : "";
  if (!track) return null;

  const snapshot: PlaybackSnapshot = {
    track,
    artist: artistNames(raw.item),
    isPlaying: Boolean(raw.is_playing),
    fetchedAt,
  };

  if (typeof raw.progress_ms === "number" && Number.isFinite(raw.progress_ms)) {
    snapshot.progressMs = raw.progress_ms;
  }
  if (typeof raw.item.duration_ms === "number" && Number.isFinite(raw.item.duration_ms)) {
    snapshot.durationMs = raw.item.duration_ms;
  }
  if (typeof raw.item.id === "string" && raw.item.id.trim()) {
    snapshot.trackId = raw.item.id.trim();
  }
  if (typeof raw.item.external_urls?.spotify === "string" && raw.item.external_urls.spotify.trim()) {
    snapshot.spotifyUrl = raw.item.external_urls.spotify.trim();
  } else if (snapshot.trackId) {
    snapshot.spotifyUrl = `https://open.spotify.com/track/${snapshot.trackId}`;
  }
  const ids = artistIds(raw.item);
  if (ids.length > 0) snapshot.artistIds = ids;

  const rawAlbum = raw.item.album?.name ?? raw.item.show?.name;
  const album = typeof rawAlbum === "string" ? sanitizeTerminalText(rawAlbum) : "";
  if (album) snapshot.album = album;

  const coverUrl = selectCoverUrl(raw.item);
  if (coverUrl) snapshot.coverUrl = coverUrl;

  const coverHiresUrl = selectHiresCoverUrl(raw.item);
  if (coverHiresUrl && coverHiresUrl !== coverUrl) snapshot.coverHiresUrl = coverHiresUrl;

  return snapshot;
}

export const __testing = {
  toPlaybackSnapshot,
};
