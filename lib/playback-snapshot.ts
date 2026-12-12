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

function selectCoverUrl(item: SpotifyTrackItem | null | undefined): string | undefined {
  if (!item) return undefined;
  const images = item.album?.images ?? item.images ?? item.show?.images;
  if (!Array.isArray(images) || images.length === 0) return undefined;
  const valid = images.filter((img) => typeof img?.url === "string" && img.url.trim());
  if (valid.length === 0) return undefined;
  // Prefer the smallest image (e.g. 64x64 thumbnail) to minimize download size
  const sorted = [...valid].sort((a, b) => (a.width ?? 9999) - (b.width ?? 9999));
  return sorted[0]?.url?.trim();
}

function artistNames(item: SpotifyTrackItem | null | undefined): string {
  if (Array.isArray(item?.artists) && item!.artists.length > 0) {
    const artists = item!.artists
      .map((artist) => (typeof artist?.name === "string" ? artist.name.trim() : ""))
      .filter(Boolean);
    if (artists.length > 0) return artists.join(", ");
  }
  // Fallback for podcasts/episodes
  if (item?.show?.name?.trim()) {
    return item.show.name.trim();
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

  const track = typeof raw.item.name === "string" ? raw.item.name.trim() : "";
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

  const album = raw.item.album?.name?.trim() ?? raw.item.show?.name?.trim();
  if (album) snapshot.album = album;

  const coverUrl = selectCoverUrl(raw.item);
  if (coverUrl) snapshot.coverUrl = coverUrl;

  return snapshot;
}

export const __testing = {
  toPlaybackSnapshot,
};
