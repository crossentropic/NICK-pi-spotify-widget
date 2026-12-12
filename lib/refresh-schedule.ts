import type { PlaybackSnapshot } from "./playback-snapshot.ts";
import { effectiveProgressMs } from "./widget-render.ts";

export const POLL_IDLE_MS = 10_000;
export const POLL_PAUSED_MS = 15_000;
export const POLL_PLAYING_MS = 5_000;
export const POLL_NEAR_END_MS = 1_500;
export const NEAR_END_THRESHOLD_MS = 5_000;
export const TRACK_END_GRACE_MS = 500;

export const MIN_POLL_PLAYING_MS = 1_000;
export const MAX_POLL_PLAYING_MS = 15_000;
export const POLL_PRESETS_MS = {
  fast: 1_500,
  normal: 3_000,
  relaxed: 5_000,
} as const;

export type PollPresetName = keyof typeof POLL_PRESETS_MS;

export function clampPollIntervalMs(ms: number): number {
  if (!Number.isFinite(ms)) return POLL_PLAYING_MS;
  return Math.min(MAX_POLL_PLAYING_MS, Math.max(MIN_POLL_PLAYING_MS, Math.round(ms)));
}

/**
 * Parses a user-supplied polling interval string into milliseconds (clamped to 1000-15000ms).
 * Accepts preset names ("fast", "normal", "relaxed"), seconds ("1.5s", "2s"), or milliseconds ("1500", "2000ms").
 */
export function parsePollIntervalArg(raw: string): number | null {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized in POLL_PRESETS_MS) {
    return POLL_PRESETS_MS[normalized as PollPresetName];
  }
  const secMatch = /^(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?$/.exec(normalized);
  if (secMatch) {
    const val = Number(secMatch[1]);
    if (!Number.isFinite(val) || val <= 0) return null;
    return clampPollIntervalMs(val * 1_000);
  }
  const msMatch = /^(\d+(?:\.\d+)?)\s*(?:ms)?$/.exec(normalized);
  if (msMatch) {
    const val = Number(msMatch[1]);
    if (!Number.isFinite(val) || val <= 0) return null;
    return clampPollIntervalMs(val);
  }
  return null;
}

/** Remaining milliseconds until a rate-limit retry deadline, or zero once it passes. */
export function computeBackoffDelayMs(retryAtMs: number, now = Date.now()): number {
  if (!Number.isFinite(retryAtMs) || !Number.isFinite(now)) return 0;
  return Math.max(0, retryAtMs - now);
}

export function remainingMs(snapshot: PlaybackSnapshot, now = Date.now()): number | null {
  if (!snapshot.isPlaying) return null;
  const progress = effectiveProgressMs(snapshot, now);
  if (progress === undefined) return null;
  if (typeof snapshot.durationMs !== "number" || snapshot.durationMs <= 0) return null;
  return snapshot.durationMs - progress;
}

export function computeRefreshDelayMs(
  snapshot: PlaybackSnapshot | null,
  now = Date.now(),
  pollPlayingMs = POLL_PLAYING_MS,
): number {
  if (!snapshot?.track) return POLL_IDLE_MS;
  if (!snapshot.isPlaying) return POLL_PAUSED_MS;

  const activePollMs = clampPollIntervalMs(pollPlayingMs);
  const remaining = remainingMs(snapshot, now);
  if (remaining === null) return activePollMs;
  if (remaining <= NEAR_END_THRESHOLD_MS) return Math.min(POLL_NEAR_END_MS, activePollMs);
  return activePollMs;
}

export function shouldRefreshAtTrackEnd(snapshot: PlaybackSnapshot, now = Date.now()): boolean {
  if (!snapshot.isPlaying || !snapshot.track) return false;
  const remaining = remainingMs(snapshot, now);
  if (remaining === null) return false;
  return remaining <= TRACK_END_GRACE_MS;
}

export function hasTrackChanged(previous: PlaybackSnapshot | null, next: PlaybackSnapshot | null): boolean {
  if (!previous?.track || !next?.track) return false;
  if (previous.trackId && next.trackId) return previous.trackId !== next.trackId;
  return `${previous.track}::${previous.artist}` !== `${next.track}::${next.artist}`;
}

/** True when the 1s display tick should re-render (extrapolated progress changes). */
export function needsDisplayProgressUpdate(snapshot: PlaybackSnapshot | null): boolean {
  return Boolean(
    snapshot?.track
      && snapshot.isPlaying
      && typeof snapshot.progressMs === "number"
      && Number.isFinite(snapshot.progressMs),
  );
}

export const __testing = {
  clampPollIntervalMs,
  parsePollIntervalArg,
  remainingMs,
  computeRefreshDelayMs,
  computeBackoffDelayMs,
  shouldRefreshAtTrackEnd,
  hasTrackChanged,
  needsDisplayProgressUpdate,
};
