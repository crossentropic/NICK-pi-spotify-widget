import assert from "node:assert/strict";
import test from "node:test";

import {
  parseLrc,
  getActiveLyricLines,
  getLyricsCacheKey,
  stripTrackNoise,
  loadLyrics,
  clearLyricsCache,
} from "../lib/lyrics.ts";

test("parseLrc parses standard timestamp formats and sorts chronologically", () => {
  const lrc = `
[00:15.20] Is this the real life?
[00:18.50] Is this just fantasy?
[01:08.560] Mama, life had just begun
[00:05.10] Intro line
[02:35] Plain seconds
`;

  const parsed = parseLrc(lrc);
  assert.equal(parsed.length, 5);
  assert.equal(parsed[0].text, "Intro line");
  assert.equal(parsed[0].timeMs, 5_100);

  assert.equal(parsed[1].text, "Is this the real life?");
  assert.equal(parsed[1].timeMs, 15_200);

  assert.equal(parsed[2].text, "Is this just fantasy?");
  assert.equal(parsed[2].timeMs, 18_500);

  assert.equal(parsed[3].text, "Mama, life had just begun");
  assert.equal(parsed[3].timeMs, 68_560);

  assert.equal(parsed[4].text, "Plain seconds");
  assert.equal(parsed[4].timeMs, 155_000);
});

test("getActiveLyricLines resolves active line in 1-line and 2-line modes", () => {
  const lyrics = [
    { timeMs: 10_000, text: "Line 1" },
    { timeMs: 20_000, text: "Line 2" },
    { timeMs: 30_000, text: "" }, // Instrumental pause
    { timeMs: 40_000, text: "Line 3" },
  ];

  // Before any lyric starts
  assert.deepEqual(getActiveLyricLines(lyrics, 5_000, 1), []);
  assert.deepEqual(getActiveLyricLines(lyrics, 5_000, 2), []);

  // During Line 1 (1-line mode)
  assert.deepEqual(getActiveLyricLines(lyrics, 15_000, 1), ["Line 1"]);

  // During Line 1 (2-line mode)
  assert.deepEqual(getActiveLyricLines(lyrics, 15_000, 2), ["Line 1", "Line 2"]);

  // During Line 2 (1-line mode)
  assert.deepEqual(getActiveLyricLines(lyrics, 25_000, 1), ["Line 2"]);

  // During Line 2 (2-line mode: next is Line 3, skipping empty pause)
  assert.deepEqual(getActiveLyricLines(lyrics, 25_000, 2), ["Line 2", "Line 3"]);

  // During instrumental pause (empty text)
  assert.deepEqual(getActiveLyricLines(lyrics, 35_000, 1), []);
  assert.deepEqual(getActiveLyricLines(lyrics, 35_000, 2), []);

  // During Line 3 (last line)
  assert.deepEqual(getActiveLyricLines(lyrics, 45_000, 1), ["Line 3"]);
  assert.deepEqual(getActiveLyricLines(lyrics, 45_000, 2), ["Line 3"]);
});

test("loadLyrics fetches, parses, and caches LRCLIB response", async () => {
  clearLyricsCache();

  let fetchCalls = 0;
  const mockFetch = async (url) => {
    fetchCalls += 1;
    assert.ok(url.includes("track_name=Bohemian+Rhapsody"));
    assert.ok(url.includes("artist_name=Queen"));
    return {
      ok: true,
      json: async () => ({
        syncedLyrics: "[00:15.20] Is this the real life?\n[00:18.50] Is this just fantasy?",
      }),
    };
  };

  const snapshot = {
    track: "Bohemian Rhapsody",
    artist: "Queen",
    trackId: "spotify:track:123",
    isPlaying: true,
    fetchedAt: Date.now(),
  };

  const result1 = await loadLyrics(snapshot, mockFetch);
  assert.equal(fetchCalls, 1);
  assert.equal(result1?.length, 2);
  assert.equal(result1[0].text, "Is this the real life?");

  // Second fetch hits cache
  const result2 = await loadLyrics(snapshot, mockFetch);
  assert.equal(fetchCalls, 1);
  assert.deepEqual(result2, result1);
});

test("loadLyrics handles 404 and instrumental tracks gracefully", async () => {
  clearLyricsCache();

  let fetchCalls = 0;
  const mockFetchNotFound = async () => {
    fetchCalls += 1;
    return { ok: false, status: 404 };
  };

  const snapshot = {
    track: "Instrumental Song",
    artist: "Unknown Artist",
    trackId: "spotify:track:456",
    isPlaying: true,
    fetchedAt: Date.now(),
  };

  const result = await loadLyrics(snapshot, mockFetchNotFound);
  assert.equal(result, null);
  assert.equal(fetchCalls, 1);

  // Negative cache hit
  const resultCached = await loadLyrics(snapshot, mockFetchNotFound);
  assert.equal(resultCached, null);
  assert.equal(fetchCalls, 1);
});

test("stripTrackNoise removes features, remasters, and edits cleanly", () => {
  assert.equal(stripTrackNoise("Sunshine (feat. Fousheé)"), "Sunshine");
  assert.equal(stripTrackNoise("Track Title [ft. Someone Else]"), "Track Title");
  assert.equal(stripTrackNoise("In The End - Remastered"), "In The End");
  assert.equal(stripTrackNoise("Bohemian Rhapsody - 2011 Remaster"), "Bohemian Rhapsody");
  assert.equal(stripTrackNoise("Song - Radio Edit"), "Song");
  assert.equal(stripTrackNoise("Single Track - Single Version"), "Single Track");
  // Leaves clean titles untouched
  assert.equal(stripTrackNoise("Sunshine"), "Sunshine");
  assert.equal(stripTrackNoise("Simon & Garfunkel"), "Simon & Garfunkel");
});

test("loadLyrics omits album_name on primary query", async () => {
  clearLyricsCache();

  let requestedUrl = "";
  const mockFetch = async (url) => {
    requestedUrl = url;
    return {
      ok: true,
      json: async () => ({ syncedLyrics: "[00:10.00] Line" }),
    };
  };

  const snapshot = {
    track: "Sunshine (feat. Fousheé)",
    artist: "Steve Lacy",
    album: "Sunshine (feat. Fousheé)", // single release
    durationMs: 290166,
    trackId: "spotify:track:sunshine1",
  };

  await loadLyrics(snapshot, mockFetch);
  assert.ok(!requestedUrl.includes("album_name="), "Primary query should not constrain album_name");
  assert.ok(requestedUrl.includes("duration=290"), "Primary query should include duration");
  assert.ok(requestedUrl.includes("artist_name=Steve+Lacy"));
});

test("loadLyrics falls back to stripped title and drops duration on 404", async () => {
  clearLyricsCache();

  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    if (calls.length === 1) {
      // First attempt (with duration & full title) fails with 404
      return { ok: false, status: 404, text: async () => "Not found" };
    }
    // Fallback attempt succeeds
    return {
      ok: true,
      status: 200,
      json: async () => ({ syncedLyrics: "[00:20.00] Fallback lyrics" }),
    };
  };

  const snapshot = {
    track: "Sunshine (feat. Fousheé)",
    artist: "Steve Lacy",
    durationMs: 285000,
    trackId: "spotify:track:sunshine2",
  };

  const lyrics = await loadLyrics(snapshot, mockFetch);
  assert.equal(calls.length, 2, "Expected exactly 2 requests (primary then fallback)");
  assert.ok(calls[0].includes("duration=285"), "First request had duration");
  assert.ok(!calls[1].includes("duration="), "Fallback request dropped duration");
  assert.ok(calls[1].includes("track_name=Sunshine&"), "Fallback request stripped '(feat. Fousheé)'");
  assert.equal(lyrics?.length, 1);
  assert.equal(lyrics?.[0].text, "Fallback lyrics");
});

test("loadLyrics preserves complex artist names (commas & ampersands) untouched", async () => {
  clearLyricsCache();

  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    return {
      ok: true,
      json: async () => ({ syncedLyrics: "[00:10.00] Lyrics" }),
    };
  };

  const snapshot = {
    track: "EARFQUAKE",
    artist: "Tyler, The Creator",
    trackId: "spotify:track:tyler1",
  };

  await loadLyrics(snapshot, mockFetch);
  assert.ok(calls[0].includes("artist_name=Tyler%2C+The+Creator"), "Artist with comma should not be split");
});

test("loadLyrics does NOT negative-cache transient network or 5xx errors", async () => {
  clearLyricsCache();

  let calls = 0;
  const mockFetch500 = async () => {
    calls += 1;
    return { ok: false, status: 500, text: async () => "Internal Server Error" };
  };

  const snapshot = {
    track: "Transient Error Track",
    artist: "Some Band",
    trackId: "spotify:track:transient1",
  };

  const firstResult = await loadLyrics(snapshot, mockFetch500);
  assert.equal(firstResult, null);
  assert.equal(calls, 1);

  // Second call should retry because 500 was not negative-cached!
  const secondResult = await loadLyrics(snapshot, mockFetch500);
  assert.equal(secondResult, null);
  assert.equal(calls, 2, "Should have retried fetch instead of hitting negative cache");
});
