import assert from "node:assert/strict";
import test from "node:test";

const {
  renderOverlayCard,
  SpotifyOverlayComponent,
  DEFAULT_OVERLAY_WIDTH,
} = await import("../lib/overlay-card.ts");

const { displayWidth, stripAnsi } = await import("../lib/widget-render.ts");

const mockTheme = {
  fg: (_color, text) => text,
};

test("renderOverlayCard formats idle state with uniform width", () => {
  const width = 42;
  const lines = renderOverlayCard(null, mockTheme, { width });
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^╭─ ♫ Spotify ─+╮$/);
  assert.match(lines[1], /^│ ♫ Nothing playing +│$/);
  assert.match(lines[2], /^╰─+╯$/);

  for (const line of lines) {
    assert.equal(displayWidth(line), width, `every line must be exactly width ${width}`);
  }
});

test("renderOverlayCard formats active playback with cover art side-by-side", () => {
  const width = 44;
  const mockArt = [
    "ART_ROW_0",
    "ART_ROW_1",
    "ART_ROW_2",
    "ART_ROW_3",
  ];

  const snapshot = {
    track: "Bohemian Rhapsody",
    artist: "Queen",
    album: "A Night at the Opera",
    isPlaying: true,
    progressMs: 120_000,
    durationMs: 355_000,
    fetchedAt: 1_700_000_000_000,
  };

  const lines = renderOverlayCard(snapshot, mockTheme, {
    width,
    coverArt: mockArt,
    now: 1_700_000_000_000,
  });

  assert.equal(lines.length, 6); // 1 top + 4 content + 1 bottom
  assert.match(lines[0], /^╭─ ♫ ▶ Spotify ─+╮$/);
  assert.match(lines[1], /ART_ROW_0  Bohemian Rhapsody/);
  assert.match(lines[2], /ART_ROW_1  Queen/);
  assert.match(lines[3], /ART_ROW_2  A Night at the Opera/);
  assert.match(lines[4], /ART_ROW_3  2:00 .* 5:55/);
  assert.match(lines[5], /^╰─+╯$/);

  for (let i = 0; i < lines.length; i += 1) {
    assert.equal(displayWidth(lines[i]), width, `line ${i} visual width must equal ${width}`);
  }
});

test("renderOverlayCard formats optional lyrics with divider", () => {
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

  // Top + 2 track info + divider + 2 lyrics + bottom = 7 lines
  assert.ok(lines.length >= 6);
  const dividerIdx = lines.findIndex((l) => l.startsWith("├"));
  assert.ok(dividerIdx > 0, "should have a lyrics divider");
  assert.match(lines[dividerIdx + 1], /Imagine there's no heaven/);

  for (const line of lines) {
    assert.equal(displayWidth(line), width);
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
