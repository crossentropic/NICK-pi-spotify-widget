import assert from "node:assert/strict";
import test from "node:test";

const {
  fetchMacOsPlaybackSnapshot,
  parseMacOsPayload,
  OSASCRIPT_PATH,
} = await import("../lib/macos-bridge.ts");
const {
  isValidSpotifyArtworkUrl,
  sanitizeTerminalText,
} = await import("../lib/playback-snapshot.ts");
const { loadCoverArt, clearCoverArtCache } = await import("../lib/cover-art.ts");

test("OSASCRIPT_PATH uses SIP-protected absolute path", () => {
  assert.equal(OSASCRIPT_PATH, "/usr/bin/osascript");
});

test("sanitizeTerminalText strips ANSI/OSC escapes, control chars, and Bidi overrides", () => {
  const malicious = "\x1b]52;c;SGVsbG8=\x07Track \x1b[31mRed\x1b[0m\r\nSpoofed \u202eReverse";
  const cleaned = sanitizeTerminalText(malicious);
  assert.equal(cleaned, "Track Red Spoofed Reverse");
});

test("isValidSpotifyArtworkUrl allows official Spotify CDNs and blocks SSRF/non-HTTPS", () => {
  assert.equal(isValidSpotifyArtworkUrl("https://i.scdn.co/image/abc123"), true);
  assert.equal(isValidSpotifyArtworkUrl("https://mosaic.scdn.co/300/abc123"), true);
  assert.equal(isValidSpotifyArtworkUrl("https://image-cdn-ak.spotifycdn.com/image/abc"), true);

  assert.equal(isValidSpotifyArtworkUrl("http://i.scdn.co/image/abc123"), false);
  assert.equal(isValidSpotifyArtworkUrl("http://127.0.0.1:8080/secret"), false);
  assert.equal(isValidSpotifyArtworkUrl("http://169.254.169.254/latest/meta-data/"), false);
  assert.equal(isValidSpotifyArtworkUrl("file:///etc/passwd"), false);
  assert.equal(isValidSpotifyArtworkUrl("https://evil.example.com/art.jpg"), false);
  assert.equal(isValidSpotifyArtworkUrl(""), false);
});

test("parseMacOsPayload converts valid JXA JSON into sanitized PlaybackSnapshot", () => {
  const payload = JSON.stringify({
    isRunning: true,
    playerState: "playing",
    trackId: "spotify:track:2JEgJc3qlzTr96IBqfeulB",
    track: "Song ||| With \x1b[31mDelimiters\x1b[0m",
    artist: "Artist\nName",
    album: "Album Title",
    positionSec: 41.5,
    durationMs: 304536,
    artworkUrl: "https://i.scdn.co/image/ab67616d0000b273e3999c2a5bcf80a80742d8ea",
  });

  const res = parseMacOsPayload(payload, 1_700_000_000_000);
  assert.equal(res.status, "ok");
  assert.equal(res.snapshot.track, "Song ||| With Delimiters");
  assert.equal(res.snapshot.artist, "Artist Name");
  assert.equal(res.snapshot.album, "Album Title");
  assert.equal(res.snapshot.isPlaying, true);
  assert.equal(res.snapshot.progressMs, 41_500);
  assert.equal(res.snapshot.durationMs, 304_536);
  assert.equal(res.snapshot.trackId, "2JEgJc3qlzTr96IBqfeulB");
  assert.equal(res.snapshot.spotifyUrl, "https://open.spotify.com/track/2JEgJc3qlzTr96IBqfeulB");
  assert.equal(res.snapshot.coverUrl, "https://i.scdn.co/image/ab67616d0000b273e3999c2a5bcf80a80742d8ea");
});

test("parseMacOsPayload drops untrusted artworkUrl and handles stopped/not-running states", () => {
  assert.deepEqual(parseMacOsPayload(JSON.stringify({ isRunning: false })), { status: "inactive" });
  assert.deepEqual(parseMacOsPayload(JSON.stringify({ isRunning: true, playerState: "stopped" })), { status: "inactive" });

  const ssrfPayload = JSON.stringify({
    isRunning: true,
    playerState: "paused",
    track: "Local MP3",
    artist: "Local Artist",
    artworkUrl: "http://127.0.0.1:2375/containers/json",
  });
  const res = parseMacOsPayload(ssrfPayload);
  assert.equal(res.status, "ok");
  assert.equal(res.snapshot.isPlaying, false);
  assert.equal(res.snapshot.coverUrl, undefined);
});

test("fetchMacOsPlaybackSnapshot returns unsupported on non-darwin and detects TCC -1743", async () => {
  const nonMac = await fetchMacOsPlaybackSnapshot({ platform: "linux" });
  assert.equal(nonMac.status, "unsupported");

  const tccDenied = await fetchMacOsPlaybackSnapshot({
    platform: "darwin",
    runner: async () => ({
      stdout: "",
      stderr: "execution error: Not authorized to send Apple events to Spotify. (-1743)",
      exitCode: 1,
    }),
  });
  assert.equal(tccDenied.status, "unauthorized");
});

test("loadCoverArt blocks SSRF / non-Spotify URLs without calling fetch", async () => {
  clearCoverArtCache();
  let called = false;
  const mockFetch = async () => {
    called = true;
    return new Response(new Uint8Array(0), { status: 200 });
  };
  const result = await loadCoverArt("http://127.0.0.1:8080/internal", 8, mockFetch);
  assert.equal(result, null);
  assert.equal(called, false);
});
