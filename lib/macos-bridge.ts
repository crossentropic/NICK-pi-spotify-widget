import { execFile } from "node:child_process";
import {
  isValidSpotifyArtworkUrl,
  sanitizeTerminalText,
  type PlaybackSnapshot,
} from "./playback-snapshot.ts";

export const OSASCRIPT_PATH = "/usr/bin/osascript";
export const MACOS_BRIDGE_TIMEOUT_MS = 1_000;
const SIGKILL_GRACE_MS = 250;
const MAX_STDOUT_BYTES = 16 * 1024;

/**
 * Hardcoded, static JXA script. No user or remote input is ever interpolated.
 * Targets Spotify strictly by bundle ID ("com.spotify.client") and checks
 * `sp.running()` directly so it never launches Spotify and never triggers a
 * System Events automation permission prompt.
 */
const SPOTIFY_JXA_SCRIPT = `(() => {
  const sp = Application("com.spotify.client");
  if (!sp.running()) return JSON.stringify({ isRunning: false });
  const state = sp.playerState();
  if (state === "stopped") return JSON.stringify({ isRunning: true, playerState: "stopped" });
  const t = sp.currentTrack;
  return JSON.stringify({
    isRunning: true,
    playerState: String(state || ""),
    trackId: String(t.id() || ""),
    track: String(t.name() || ""),
    artist: String(t.artist() || ""),
    album: String(t.album() || ""),
    positionSec: Number(sp.playerPosition() || 0),
    durationMs: Number(t.duration() || 0),
    artworkUrl: String(t.artworkUrl() || "")
  });
})()`;

export type MacOsBridgeResult =
  | { status: "ok"; snapshot: PlaybackSnapshot }
  | { status: "inactive" }
  | { status: "unauthorized"; message: string }
  | { status: "unsupported" }
  | { status: "error"; message: string };

interface RawMacOsPayload {
  isRunning?: unknown;
  playerState?: unknown;
  trackId?: unknown;
  track?: unknown;
  artist?: unknown;
  album?: unknown;
  positionSec?: unknown;
  durationMs?: unknown;
  artworkUrl?: unknown;
}

export type OsascriptRunner = () => Promise<{ stdout: string; stderr: string; exitCode: number | null }>;

let inFlightQuery: Promise<MacOsBridgeResult> | null = null;

function defaultOsascriptRunner(): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const child = execFile(
      OSASCRIPT_PATH,
      ["-l", "JavaScript", "-e", SPOTIFY_JXA_SCRIPT],
      {
        shell: false,
        maxBuffer: MAX_STDOUT_BYTES,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: process.env.HOME ?? "/tmp",
        },
      },
      (error, stdout, stderr) => {
        if (killTimer) clearTimeout(killTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (settled) return;
        settled = true;
        const exitCode = error && typeof (error as { code?: unknown }).code === "number"
          ? ((error as { code: number }).code)
          : error ? 1 : 0;
        resolve({
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : (error?.message ?? ""),
          exitCode,
        });
      },
    );

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        if (!settled && child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, SIGKILL_GRACE_MS);
      killTimer.unref?.();
    }, MACOS_BRIDGE_TIMEOUT_MS);
    timeoutTimer.unref?.();
  });
}

function normalizeSpotifyTrackId(rawId: string): string | undefined {
  const trimmed = rawId.trim();
  if (!trimmed) return undefined;
  const match = /^spotify:(?:track|episode):([A-Za-z0-9]+)$/.exec(trimmed);
  if (match) return match[1];
  return /^[A-Za-z0-9]+$/.test(trimmed) ? trimmed : undefined;
}

export function parseMacOsPayload(stdout: string, fetchedAt = Date.now()): MacOsBridgeResult {
  const trimmed = stdout.trim();
  if (!trimmed) return { status: "inactive" };

  let parsed: RawMacOsPayload;
  try {
    parsed = JSON.parse(trimmed) as RawMacOsPayload;
  } catch {
    return { status: "error", message: "Invalid JSON from macOS Spotify bridge." };
  }

  if (!parsed || typeof parsed !== "object" || !parsed.isRunning) {
    return { status: "inactive" };
  }

  const state = typeof parsed.playerState === "string" ? parsed.playerState.toLowerCase() : "";
  if (state === "stopped" || !state) {
    return { status: "inactive" };
  }

  const track = typeof parsed.track === "string" ? sanitizeTerminalText(parsed.track) : "";
  if (!track) return { status: "inactive" };

  const artist = typeof parsed.artist === "string"
    ? (sanitizeTerminalText(parsed.artist) || "Unknown artist")
    : "Unknown artist";

  const snapshot: PlaybackSnapshot = {
    track,
    artist,
    isPlaying: state === "playing",
    fetchedAt,
  };

  if (typeof parsed.positionSec === "number" && Number.isFinite(parsed.positionSec) && parsed.positionSec >= 0) {
    snapshot.progressMs = Math.round(parsed.positionSec * 1_000);
  }
  if (typeof parsed.durationMs === "number" && Number.isFinite(parsed.durationMs) && parsed.durationMs > 0) {
    snapshot.durationMs = Math.round(parsed.durationMs);
  }
  if (typeof parsed.trackId === "string") {
    const id = normalizeSpotifyTrackId(parsed.trackId);
    if (id) {
      snapshot.trackId = id;
      snapshot.spotifyUrl = `https://open.spotify.com/track/${id}`;
    }
  }
  if (typeof parsed.album === "string") {
    const album = sanitizeTerminalText(parsed.album);
    if (album) snapshot.album = album;
  }
  if (typeof parsed.artworkUrl === "string") {
    const url = parsed.artworkUrl.trim();
    if (isValidSpotifyArtworkUrl(url)) {
      snapshot.coverUrl = url;
    }
  }

  return { status: "ok", snapshot };
}

export async function fetchMacOsPlaybackSnapshot(options?: {
  platform?: NodeJS.Platform;
  runner?: OsascriptRunner;
  now?: number;
}): Promise<MacOsBridgeResult> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") {
    return { status: "unsupported" };
  }

  // Concurrency guard: never stack overlapping osascript processes
  if (inFlightQuery && !options?.runner) {
    return inFlightQuery;
  }

  const runner = options?.runner ?? defaultOsascriptRunner;
  const run = (async (): Promise<MacOsBridgeResult> => {
    const { stdout, stderr, exitCode } = await runner();
    if (exitCode !== 0) {
      if (stderr.includes("-1743") || /not authorized to send apple events/i.test(stderr)) {
        return {
          status: "unauthorized",
          message: "macOS denied Automation permission for Spotify (-1743). Enable it in System Settings -> Privacy & Security -> Automation, or stay on Cloud API mode.",
        };
      }
      return { status: "error", message: stderr.trim() || "osascript exited with error" };
    }
    return parseMacOsPayload(stdout, options?.now ?? Date.now());
  })();

  if (!options?.runner) {
    inFlightQuery = run.finally(() => {
      inFlightQuery = null;
    });
    return inFlightQuery;
  }

  return run;
}

export const __testing = {
  SPOTIFY_JXA_SCRIPT,
  normalizeSpotifyTrackId,
  parseMacOsPayload,
};
