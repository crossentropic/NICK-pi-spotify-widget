import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, removalErrorText, type CredentialRemovalResult } from "./auth-store.ts";
import { clampPollIntervalMs, parsePollIntervalArg, POLL_PLAYING_MS } from "./refresh-schedule.ts";

export const BUNDLED_CLIENT_ID = "";
export const SPOTIFY_DASHBOARD_URL = "https://developer.spotify.com/dashboard";

export const REDIRECT_URI = "http://127.0.0.1:8888/callback";
export const CALLBACK_HOST = "127.0.0.1";
export const CALLBACK_PORT = 8888;
export const CALLBACK_PATH = "/callback";

export const SCOPES = [
  "user-read-playback-state",
  "user-read-currently-playing",
  "user-modify-playback-state",
] as const;

export const SPOTIFY_AUTH_URL = "https://accounts.spotify.com/authorize";
export const SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token";
export const SPOTIFY_API_BASE = "https://api.spotify.com/v1";

export const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
/** @deprecated use refresh-schedule constants */
export const POLL_INTERVAL_MS = 5 * 1000;

export const AUTH_FILE_NAME = "pi-spotify-widget-auth.json";
export const CONFIG_FILE_NAME = "pi-spotify-widget-config.json";
export const WIDGET_ID = "pi-spotify-widget";

export type ClientIdSource = "environment" | "stored" | "bundled" | "missing";
export type PlaybackSource = "api" | "macos" | "auto";
export type DisplayVariant = "overlay" | "dock" | "both" | "off";
export type LyricsMode = "1" | "2" | "off";

export const PLAYBACK_SOURCES: readonly PlaybackSource[] = ["api", "macos", "auto"] as const;
export const DISPLAY_VARIANTS: readonly DisplayVariant[] = ["overlay", "dock", "both", "off"] as const;
export const LYRICS_MODES: readonly LyricsMode[] = ["1", "2", "off"] as const;

export function parsePlaybackSource(raw: string | undefined): PlaybackSource | null {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "api" || normalized === "macos" || normalized === "auto") {
    return normalized;
  }
  return null;
}

export function parseDisplayVariant(raw: string | undefined): DisplayVariant | null {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "overlay" || normalized === "box") {
    return "overlay";
  }
  if (normalized === "dock" || normalized === "both" || normalized === "off") {
    return normalized;
  }
  return null;
}

export function parseLyricsMode(raw: string | undefined): LyricsMode | null {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "1" || normalized === "1-line" || normalized === "1line" || normalized === "one" || normalized === "single") {
    return "1";
  }
  if (normalized === "2" || normalized === "2-line" || normalized === "2line" || normalized === "two" || normalized === "double") {
    return "2";
  }
  if (normalized === "off" || normalized === "0" || normalized === "false" || normalized === "none") {
    return "off";
  }
  if (normalized === "on" || normalized === "true") {
    return "1";
  }
  return null;
}

export interface SpotifyClientConfigRecord {
  clientId?: string;
  pollIntervalMs?: number;
  playbackSource?: PlaybackSource;
  displayVariant?: DisplayVariant;
  lyricsMode?: LyricsMode;
  pixelated?: boolean;
  updatedAt: string;
}

export function getConfigFilePath(): string {
  return join(getAgentDir(), CONFIG_FILE_NAME);
}

function ensureAgentDir(): void {
  try {
    mkdirSync(getAgentDir(), { recursive: true });
  } catch {
    // ignore
  }
}

function readConfigRecord(): Partial<SpotifyClientConfigRecord> {
  const file = getConfigFilePath();
  try {
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    return parsed && typeof parsed === "object" ? (parsed as Partial<SpotifyClientConfigRecord>) : {};
  } catch {
    return {};
  }
}

function writeConfigRecord(patch: Partial<SpotifyClientConfigRecord>): void {
  ensureAgentDir();
  const file = getConfigFilePath();
  const existing = readConfigRecord();
  const record: SpotifyClientConfigRecord = {
    ...existing,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(file, JSON.stringify(record, null, 2), "utf-8");
  try {
    chmodSync(file, 0o600);
  } catch {
    // ignore chmod errors on platforms without POSIX modes
  }
}

export function loadStoredClientId(): string | undefined {
  const parsed = readConfigRecord();
  const trimmed = typeof parsed.clientId === "string" ? parsed.clientId.trim() : "";
  return trimmed || undefined;
}

export function saveStoredClientId(clientId: string): void {
  writeConfigRecord({ clientId: clientId.trim() });
}

export function loadStoredPollIntervalMs(): number | undefined {
  const parsed = readConfigRecord();
  if (typeof parsed.pollIntervalMs !== "number" || !Number.isFinite(parsed.pollIntervalMs)) {
    return undefined;
  }
  return clampPollIntervalMs(parsed.pollIntervalMs);
}

export function saveStoredPollIntervalMs(ms: number): number {
  const clamped = clampPollIntervalMs(ms);
  writeConfigRecord({ pollIntervalMs: clamped });
  return clamped;
}

export function resolvePollIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const envRaw = env.PI_SPOTIFY_POLL_MS?.trim();
  if (envRaw) {
    const parsed = parsePollIntervalArg(envRaw);
    if (parsed !== null) return parsed;
  }
  const stored = loadStoredPollIntervalMs();
  if (stored !== undefined) return stored;
  return POLL_PLAYING_MS;
}

export function loadStoredPlaybackSource(): PlaybackSource | undefined {
  const parsed = readConfigRecord();
  return parsePlaybackSource(parsed.playbackSource) ?? undefined;
}

export function saveStoredPlaybackSource(source: PlaybackSource): PlaybackSource {
  writeConfigRecord({ playbackSource: source });
  return source;
}

export function resolvePlaybackSource(env: NodeJS.ProcessEnv = process.env): PlaybackSource {
  const envParsed = parsePlaybackSource(env.PI_SPOTIFY_SOURCE);
  if (envParsed) return envParsed;
  const stored = loadStoredPlaybackSource();
  if (stored) return stored;
  return "api";
}

export function loadStoredDisplayVariant(): DisplayVariant | undefined {
  const parsed = readConfigRecord();
  return parseDisplayVariant(parsed.displayVariant) ?? undefined;
}

export function saveStoredDisplayVariant(variant: DisplayVariant): DisplayVariant {
  writeConfigRecord({ displayVariant: variant });
  return variant;
}

export function resolveDisplayVariant(env: NodeJS.ProcessEnv = process.env): DisplayVariant {
  const envParsed = parseDisplayVariant(env.PI_SPOTIFY_DISPLAY);
  if (envParsed) return envParsed;
  const stored = loadStoredDisplayVariant();
  if (stored) return stored;
  return "overlay";
}

export function loadStoredPixelated(): boolean | undefined {
  const parsed = readConfigRecord();
  return typeof parsed.pixelated === "boolean" ? parsed.pixelated : undefined;
}

export function saveStoredPixelated(pixelated: boolean): boolean {
  writeConfigRecord({ pixelated });
  return pixelated;
}

export function resolvePixelated(env: NodeJS.ProcessEnv = process.env): boolean {
  const envRaw = env.PI_SPOTIFY_PIXELATE?.trim().toLowerCase();
  if (envRaw === "false" || envRaw === "0" || envRaw === "off") return false;
  if (envRaw === "true" || envRaw === "1" || envRaw === "on") return true;
  const stored = loadStoredPixelated();
  if (stored !== undefined) return stored;
  return true;
}

export function loadStoredLyricsMode(): LyricsMode | undefined {
  const parsed = readConfigRecord();
  return parseLyricsMode(parsed.lyricsMode) ?? undefined;
}

export function saveStoredLyricsMode(mode: LyricsMode): LyricsMode {
  writeConfigRecord({ lyricsMode: mode });
  return mode;
}

export function resolveLyricsMode(env: NodeJS.ProcessEnv = process.env): LyricsMode {
  const envParsed = parseLyricsMode(env.PI_SPOTIFY_LYRICS);
  if (envParsed) return envParsed;
  const stored = loadStoredLyricsMode();
  if (stored) return stored;
  return "2";
}

export function clearStoredClientId(
  removeFile: (file: string) => void = rmSync,
): CredentialRemovalResult {
  const file = getConfigFilePath();
  try {
    removeFile(file);
    return { removed: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return { removed: true };
    return { removed: false, error: removalErrorText(error) };
  }
}

export function resolveClientIdSource(env: NodeJS.ProcessEnv = process.env): ClientIdSource {
  if (env.PI_SPOTIFY_CLIENT_ID?.trim()) return "environment";
  if (loadStoredClientId()) return "stored";
  if (BUNDLED_CLIENT_ID) return "bundled";
  return "missing";
}

export function resolveClientId(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_SPOTIFY_CLIENT_ID?.trim();
  if (override) return override;
  const stored = loadStoredClientId();
  if (stored) return stored;
  return BUNDLED_CLIENT_ID;
}

export function clientIdStatusText(env: NodeJS.ProcessEnv = process.env): string {
  const source = resolveClientIdSource(env);
  if (source === "environment") {
    return "Spotify Client ID: configured via PI_SPOTIFY_CLIENT_ID environment variable.";
  }
  if (source === "stored") {
    return "Spotify Client ID: configured via /spotify:login.";
  }
  if (source === "bundled") {
    return "Spotify Client ID: configured via bundled app.";
  }
  return "Spotify Client ID: not configured. Run /spotify:login.";
}

export function requireClientId(env: NodeJS.ProcessEnv = process.env): string {
  const clientId = resolveClientId(env);
  if (!clientId) {
    throw new Error(
      "Spotify Client ID is not configured. Run /spotify:login to open the Spotify Developer Dashboard and enter your Client ID.",
    );
  }
  return clientId;
}

export function scopeString(): string {
  return SCOPES.join(" ");
}
