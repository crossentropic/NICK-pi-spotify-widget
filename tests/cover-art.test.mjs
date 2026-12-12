import assert from "node:assert/strict";
import test from "node:test";
import jpeg from "jpeg-js";

const {
  clearCoverArtCache,
  decodeJpeg,
  downsampleRgba,
  getCachedCoverArt,
  hasCachedCoverArt,
  loadCoverArt,
  renderCoverArtFromJpeg,
  renderPlaceholderArt,
  rgbToHalfBlockLines,
} = await import("../lib/cover-art.ts");

const { toPlaybackSnapshot } = await import("../lib/playback-snapshot.ts");
const { renderSnapshot, rightAlignLines, stripAnsi } = await import("../lib/widget-render.ts");

test("renderPlaceholderArt produces an 8x4 placeholder block", () => {
  const lines = renderPlaceholderArt(8);
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^┌─+┐$/);
  assert.match(lines[2], /♫/);
  assert.match(lines[3], /^└─+┘$/);
});

test("rgbToHalfBlockLines converts 8x8 pixels into 4 ANSI half-block lines", () => {
  const pixels = [];
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      pixels.push({ r: 10 * x, g: 20 * y, b: 150 });
    }
  }
  const lines = rgbToHalfBlockLines(pixels, 8, 8);
  assert.equal(lines.length, 4);
  // Each line has 8 half-block chars
  assert.equal(stripAnsi(lines[0]), "▀".repeat(8));
  // Has 24-bit color sequences
  assert.match(lines[0], /\x1b\[38;2;\d+;\d+;\d+;48;2;\d+;\d+;\d+m▀/);
});

test("downsampleRgba averages a 16x16 image down to 8x8", () => {
  const raw = Buffer.alloc(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i += 1) {
    raw[i * 4] = 200; // R
    raw[i * 4 + 1] = 100; // G
    raw[i * 4 + 2] = 50; // B
    raw[i * 4 + 3] = 255; // A
  }
  const source = { width: 16, height: 16, data: raw };
  const downsampled = downsampleRgba(source, 8, 8);
  assert.equal(downsampled.length, 64);
  assert.equal(downsampled[0].r, 232);
  assert.equal(downsampled[0].g, 91);
  assert.equal(downsampled[0].b, 20);
});

test("renderCoverArtFromJpeg decodes and downsamples a synthetic JPEG", () => {
  const raw = Buffer.alloc(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i += 1) {
    raw[i * 4] = 180;
    raw[i * 4 + 1] = 90;
    raw[i * 4 + 2] = 40;
    raw[i * 4 + 3] = 255;
  }
  const encoded = jpeg.encode({ data: raw, width: 16, height: 16 }, 90);
  const lines = renderCoverArtFromJpeg(encoded.data, 8);
  assert.ok(Array.isArray(lines));
  assert.equal(lines.length, 4);
  assert.equal(stripAnsi(lines[0]), "▀".repeat(8));
});

test("loadCoverArt caches result and deduplicates in-flight requests", async () => {
  clearCoverArtCache();

  const raw = Buffer.alloc(8 * 8 * 4);
  raw.fill(120);
  const encoded = jpeg.encode({ data: raw, width: 8, height: 8 }, 90);

  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls += 1;
    return new Response(encoded.data, { status: 200 });
  };

  const url = "https://i.scdn.co/image/test-art-123";
  assert.equal(hasCachedCoverArt(url), false);

  // Trigger two parallel loads for same URL
  const [res1, res2] = await Promise.all([
    loadCoverArt(url, 8, mockFetch),
    loadCoverArt(url, 8, mockFetch),
  ]);

  assert.equal(fetchCalls, 1, "in-flight requests should be deduplicated");
  assert.ok(res1);
  assert.deepEqual(res1, res2);
  assert.equal(hasCachedCoverArt(url), true);
  assert.deepEqual(getCachedCoverArt(url), res1);

  // A subsequent call reads directly from cache without fetching
  const res3 = await loadCoverArt(url, 8, mockFetch);
  assert.equal(fetchCalls, 1);
  assert.deepEqual(res3, res1);
});

test("toPlaybackSnapshot extracts album name and smallest cover thumbnail for tracks", () => {
  const snapshot = toPlaybackSnapshot({
    is_playing: true,
    item: {
      name: "Track with Album",
      artists: [{ name: "Band" }],
      album: {
        name: "Greatest Hits",
        images: [
          { url: "https://i.scdn.co/image/large", width: 640, height: 640 },
          { url: "https://i.scdn.co/image/small", width: 64, height: 64 },
          { url: "https://i.scdn.co/image/medium", width: 300, height: 300 },
        ],
      },
    },
  });

  assert.equal(snapshot?.album, "Greatest Hits");
  assert.equal(snapshot?.coverUrl, "https://i.scdn.co/image/small");
});

test("toPlaybackSnapshot extracts podcast show name and episode cover art", () => {
  const snapshot = toPlaybackSnapshot({
    is_playing: true,
    currently_playing_type: "episode",
    item: {
      name: "Episode #42: Deep Dive",
      artists: [], // podcasts have empty artists
      show: {
        name: "Tech Podcast",
      },
      images: [
        { url: "https://i.scdn.co/image/ep-art", width: 300, height: 300 },
      ],
    },
  });

  assert.equal(snapshot?.track, "Episode #42: Deep Dive");
  assert.equal(snapshot?.artist, "Tech Podcast");
  assert.equal(snapshot?.album, "Tech Podcast");
  assert.equal(snapshot?.coverUrl, "https://i.scdn.co/image/ep-art");
});

test("renderSnapshot formats side-by-side horizontal card when coverArt is provided", () => {
  const theme = { fg: (_c, t) => t };
  const mockArt = [
    "ART_LINE_0",
    "ART_LINE_1",
    "ART_LINE_2",
    "ART_LINE_3",
  ];
  const snap = {
    track: "Bohemian Rhapsody",
    artist: "Queen",
    album: "A Night at the Opera",
    isPlaying: true,
    progressMs: 120_000,
    durationMs: 355_000,
    fetchedAt: 1_700_000_000_000,
  };

  const lines = renderSnapshot(snap, theme, { coverArt: mockArt, now: 1_700_000_000_000 });
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^ART_LINE_0  ♫ ▶ Bohemian Rhapsody/);
  assert.match(lines[1], /^ART_LINE_1  Queen/);
  assert.match(lines[2], /^ART_LINE_2  2:00 .* 5:55/);
  assert.match(lines[3], /^ART_LINE_3  A Night at the Opera/);
});

test("renderUnpixelatedCoverArt produces native graphics protocol lines or falls back", async () => {
  const { renderUnpixelatedCoverArt, encodeKittyRgba } = await import("../lib/cover-art.ts");
  const raw = Buffer.alloc(16 * 16 * 4);
  raw.fill(150);
  const encoded = jpeg.encode({ data: raw, width: 16, height: 16 }, 90);

  // Directly verify Kitty RGBA encoder
  const kittySeq = encodeKittyRgba(raw, 16, 16, 12);
  assert.match(kittySeq, /^\x1b_Ga=T,f=32,s=16,v=16,c=12,C=1,q=2;[A-Za-z0-9+/=]+\x1b\\$/);

  // Unpixelated cover art produces correct row count
  const lines = renderUnpixelatedCoverArt(encoded.data, 12);
  assert.ok(Array.isArray(lines));
  assert.equal(lines.length, 6); // 12 columns / 2 = 6 rows
});
