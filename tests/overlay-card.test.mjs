import assert from "node:assert/strict";
import test from "node:test";

const {
  renderOverlayCard,
  SpotifyOverlayComponent,
  visualWidth,
  DEFAULT_OVERLAY_WIDTH,
} = await import("../lib/overlay-card.ts");

const { rgbToHalfBlockLines } = await import("../lib/cover-art.ts");
const { stripAnsi } = await import("../lib/widget-render.ts");

const mockTheme = {
  fg: (_color, text) => text,
};

const ansiTheme = {
  fg: (color, text) => {
    const codes = {
      accent: "36",
      dim: "2",
      muted: "90",
      success: "32",
      error: "31",
      border: "34",
    };
    return `\x1b[${codes[color] ?? "0"}m${text}\x1b[0m`;
  },
};

test("renderOverlayCard formats idle state with outer border and uniform width", () => {
  const width = 42;
  const lines = renderOverlayCard(null, mockTheme, { width });
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^╭─ ♫ Spotify ─+╮$/);
  assert.match(lines[1], /^│ ♫ Nothing playing +│$/);
  assert.match(lines[2], /^╰─+╯$/);

  for (const line of lines) {
    assert.equal(visualWidth(line), width, `every line must be exactly width ${width}`);
  }
});

test("renderOverlayCard allocates full text width and aligns border with Truecolor ANSI cover art", () => {
  const width = 46;
  // Build real 12x12 Truecolor half-block art (6 lines, 12 visible columns each, ~450 ANSI bytes per line)
  const pixels = Array.from({ length: 12 * 12 }, (_, i) => ({
    r: (i * 7) % 256,
    g: (i * 13) % 256,
    b: (i * 19) % 256,
  }));
  const ansiArt = rgbToHalfBlockLines(pixels, 12, 12);
  assert.equal(ansiArt.length, 6);
  assert.equal(visualWidth(ansiArt[0]), 12);

  const snapshot = {
    track: "Bohemian Rhapsody",
    artist: "Queen",
    album: "A Night at the Opera",
    isPlaying: true,
    progressMs: 120_000,
    durationMs: 355_000,
    fetchedAt: 1_700_000_000_000,
  };

  const lines = renderOverlayCard(snapshot, ansiTheme, {
    width,
    coverArt: ansiArt,
    now: 1_700_000_000_000,
  });

  // 1 top border + 6 content rows (matching 12x12 art height) + 1 bottom border = 8 lines
  assert.equal(lines.length, 8);

  const plain = lines.map(stripAnsi);
  assert.match(plain[0], /^╭─ ♫ ▶ Spotify ─+╮$/);
  // Track, artist, and album must NOT be truncated when they fit in the 29-col text area!
  assert.match(plain[1], /^│ ▀{12} Bohemian Rhapsody +│$/);
  assert.match(plain[2], /^│ ▀{12} Queen +│$/);
  assert.match(plain[3], /^│ ▀{12} A Night at the Opera +│$/);
  assert.match(plain[4], /^│ ▀{12} 2:00 .* 5:55 +│$/);
  // Rows beneath timestamp still align flush to the outer right border
  assert.match(plain[5], /^│ ▀{12} +│$/);
  assert.match(plain[6], /^│ ▀{12} +│$/);
  assert.match(plain[7], /^╰─+╯$/);

  for (let i = 0; i < lines.length; i += 1) {
    assert.equal(visualWidth(lines[i]), width, `line ${i} visual width must equal ${width}`);
    assert.equal(plain[i].length, width, `stripped line ${i} length must equal ${width}`);
  }
});

test("renderOverlayCard formats optional lyrics cleanly without internal divider lines", () => {
  const width = 40;
  const snapshot = {
    track: "Imagine",
    artist: "John Lennon",
    isPlaying: true,
    progressMs: 30_000,
    durationMs: 183_000,
    fetchedAt: 1_700_000_000_000,
  };

  const lyrics = [
    "Imagine there's no heaven",
    "It's easy if you try",
  ];

  const lines = renderOverlayCard(snapshot, mockTheme, {
    width,
    lyrics,
    now: 1_700_000_000_000,
  });

  // 1 top + 3 track info + 1 blank top spacer + 2 lyrics + 1 bottom = 8 lines
  assert.equal(lines.length, 8);
  assert.ok(!lines.some((l) => l.includes("├")), "must not draw internal divider lines");
  assert.match(lines[4], /^│ +│$/);
  assert.match(lines[5], /^│ Imagine there's no heaven +│$/);

  for (const line of lines) {
    assert.equal(visualWidth(line), width);
  }
});

test("renderOverlayCard wraps long current lyric across two lines instead of showing next line", () => {
  const width = 36; // contentW = 32
  const snapshot = {
    track: "Bohemian Rhapsody",
    artist: "Queen",
    isPlaying: true,
    progressMs: 30_000,
    durationMs: 355_000,
    fetchedAt: 1_700_000_000_000,
  };

  const lyrics = [
    "Because I'm easy come, easy go, little high, little low",
    "Any way the wind blows doesn't really matter",
  ];

  const lines = renderOverlayCard(snapshot, mockTheme, {
    width,
    lyrics,
  });

  // Long lyric wraps across both lines 5 and 6
  assert.equal(lines.length, 8);
  assert.match(lines[5], /^│ Because I'm easy come, easy go, +│$/);
  assert.match(lines[6], /^│ little high, little low +│$/);
  assert.ok(!lines.some((l) => l.includes("Any way the wind blows")), "next line should be replaced by wrapped current line");

  for (const line of lines) {
    assert.equal(visualWidth(line), width);
  }
});

test("SpotifyOverlayComponent caches lines and requests render on update", () => {
  let renderRequested = 0;
  const mockTui = {
    requestRender: () => {
      renderRequested += 1;
    },
  };

  const component = new SpotifyOverlayComponent(mockTheme, 42, mockTui);
  const initialLines = component.render(42);
  assert.equal(initialLines.length, 3);

  // Calling render again returns cached instance
  const cached = component.render(42);
  assert.equal(cached, initialLines);

  // Update triggers invalidate and requests render
  component.update({
    track: "Song Title",
    artist: "Artist",
    isPlaying: true,
    fetchedAt: 1_700_000_000_000,
  });

  assert.equal(renderRequested, 1);
  const updated = component.render(42);
  assert.notEqual(updated, initialLines);
  assert.match(updated[1], /Song Title/);
});
