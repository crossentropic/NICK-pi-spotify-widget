import assert from "node:assert/strict";
import test from "node:test";

const {
  clampPollIntervalMs,
  computeRefreshDelayMs,
  computeBackoffDelayMs,
  parsePollIntervalArg,
  shouldRefreshAtTrackEnd,
  hasTrackChanged,
  needsDisplayProgressUpdate,
  remainingMs,
  MIN_POLL_PLAYING_MS,
  MAX_POLL_PLAYING_MS,
  POLL_IDLE_MS,
  POLL_PAUSED_MS,
  POLL_PLAYING_MS,
  POLL_PRESETS_MS,
  POLL_NEAR_END_MS,
} = await import("../lib/refresh-schedule.ts");

const baseSnapshot = {
  track: "Song",
  artist: "Artist",
  isPlaying: true,
  progressMs: 30_000,
  durationMs: 60_000,
  fetchedAt: Date.now(),
};

test("hasTrackChanged prefers Spotify IDs when both snapshots have them", () => {
  const original = { ...baseSnapshot, trackId: "original" };
  assert.equal(hasTrackChanged(original, { ...original, trackId: "alternate" }), true);
  assert.equal(hasTrackChanged(original, { ...original, track: "New title", artist: "New artist" }), false);
});

test("hasTrackChanged falls back to labels if either ID is missing", () => {
  const renamed = { ...baseSnapshot, track: "Other Song" };
  const otherArtist = { ...baseSnapshot, artist: "Other Artist" };
  const identified = { ...baseSnapshot, trackId: "original" };

  assert.equal(hasTrackChanged(baseSnapshot, { ...baseSnapshot }), false);
  assert.equal(hasTrackChanged(baseSnapshot, renamed), true);
  assert.equal(hasTrackChanged(baseSnapshot, otherArtist), true);
  assert.equal(hasTrackChanged(identified, baseSnapshot), false);
  assert.equal(hasTrackChanged(baseSnapshot, identified), false);
  assert.equal(hasTrackChanged(identified, renamed), true);
  assert.equal(hasTrackChanged(renamed, identified), true);
});

test("hasTrackChanged ignores entering or leaving idle", () => {
  const idle = { ...baseSnapshot, track: "", artist: "", isPlaying: false };
  assert.equal(hasTrackChanged(null, baseSnapshot), false);
  assert.equal(hasTrackChanged(idle, baseSnapshot), false);
  assert.equal(hasTrackChanged(baseSnapshot, idle), false);
});

test("computeRefreshDelayMs uses playing interval by default", () => {
  assert.equal(computeRefreshDelayMs(baseSnapshot), POLL_PLAYING_MS);
});

test("computeRefreshDelayMs speeds up near track end", () => {
  const nearEnd = {
    ...baseSnapshot,
    progressMs: 56_500,
    fetchedAt: Date.now(),
  };
  assert.equal(computeRefreshDelayMs(nearEnd), POLL_NEAR_END_MS);
});

test("computeRefreshDelayMs slows down when paused", () => {
  assert.equal(
    computeRefreshDelayMs({ ...baseSnapshot, isPlaying: false }),
    POLL_PAUSED_MS,
  );
});

test("computeRefreshDelayMs uses idle interval without track", () => {
  assert.equal(computeRefreshDelayMs(null), POLL_IDLE_MS);
});

test("computeBackoffDelayMs returns only the remaining time before retry", () => {
  assert.equal(computeBackoffDelayMs(10_000, 8_000), 2_000);
  assert.equal(computeBackoffDelayMs(10_000, 10_000), 0);
  assert.equal(computeBackoffDelayMs(10_000, 12_000), 0);
  assert.equal(computeBackoffDelayMs(Number.NaN, 8_000), 0);
});

test("computeBackoffDelayMs honours a date-based Retry-After beyond the 5s cadence", () => {
  // Retry-After: Wed, 21 Oct 2026 07:28:00 GMT, parsed at a fixed clock.
  const now = Date.parse("Wed, 21 Oct 2026 07:17:00 GMT");
  const retryAtMs = Date.parse("Wed, 21 Oct 2026 07:28:00 GMT");
  const delay = computeBackoffDelayMs(retryAtMs, now);

  assert.equal(delay, 11 * 60 * 1_000);
  assert.ok(delay > POLL_PLAYING_MS);

  // The polling loop takes the larger of the normal cadence and the back-off.
  const scheduled = Math.max(computeRefreshDelayMs(baseSnapshot, now), delay);
  assert.equal(scheduled, delay);

  // A date already in the past leaves no remaining back-off.
  assert.equal(computeBackoffDelayMs(retryAtMs, retryAtMs + 60_000), 0);
});

test("shouldRefreshAtTrackEnd triggers at extrapolated end", () => {
  const ending = {
    ...baseSnapshot,
    progressMs: 59_600,
    fetchedAt: Date.now() - 500,
  };
  assert.equal(shouldRefreshAtTrackEnd(ending), true);
  assert.equal(remainingMs(ending) <= 500, true);
});

test("needsDisplayProgressUpdate skips snapshots without changing progress", () => {
  assert.equal(needsDisplayProgressUpdate(null), false);
  assert.equal(needsDisplayProgressUpdate({ ...baseSnapshot, track: "" }), false);
  assert.equal(needsDisplayProgressUpdate({ ...baseSnapshot, isPlaying: false }), false);
  assert.equal(needsDisplayProgressUpdate({ ...baseSnapshot, progressMs: undefined }), false);
  assert.equal(needsDisplayProgressUpdate({ ...baseSnapshot, progressMs: Number.NaN }), false);
  assert.equal(needsDisplayProgressUpdate(baseSnapshot), true);
});

test("parsePollIntervalArg accepts presets, seconds, and milliseconds with clamping", () => {
  assert.equal(parsePollIntervalArg("fast"), POLL_PRESETS_MS.fast);
  assert.equal(parsePollIntervalArg("normal"), POLL_PRESETS_MS.normal);
  assert.equal(parsePollIntervalArg("relaxed"), POLL_PRESETS_MS.relaxed);
  assert.equal(parsePollIntervalArg("2s"), 2_000);
  assert.equal(parsePollIntervalArg("1.5s"), 1_500);
  assert.equal(parsePollIntervalArg("2500"), 2_500);
  assert.equal(parsePollIntervalArg("2500ms"), 2_500);
  assert.equal(parsePollIntervalArg("200"), MIN_POLL_PLAYING_MS);
  assert.equal(parsePollIntervalArg("60s"), MAX_POLL_PLAYING_MS);
  assert.equal(parsePollIntervalArg("bogus"), null);
  assert.equal(parsePollIntervalArg("0"), null);
  assert.equal(parsePollIntervalArg("-500"), null);
});

test("computeRefreshDelayMs honours custom playing poll interval", () => {
  const now = baseSnapshot.fetchedAt;
  assert.equal(computeRefreshDelayMs(baseSnapshot, now, 2_000), 2_000);
  assert.equal(computeRefreshDelayMs(baseSnapshot, now, 1_000), 1_000);
  // Clamps out-of-range values
  assert.equal(clampPollIntervalMs(250), MIN_POLL_PLAYING_MS);
  assert.equal(clampPollIntervalMs(99_999), MAX_POLL_PLAYING_MS);
  // Near-end does not slow down an even faster custom poll interval
  const nearEnd = { ...baseSnapshot, progressMs: 57_000, fetchedAt: now };
  assert.equal(computeRefreshDelayMs(nearEnd, now, 1_000), 1_000);
  assert.equal(computeRefreshDelayMs(nearEnd, now, 3_000), POLL_NEAR_END_MS);
});
