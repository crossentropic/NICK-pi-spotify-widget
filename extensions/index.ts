/**
 * pi-spotify-widget - Pi coding-agent extension
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type OverlayHandle, getCapabilities } from "@earendil-works/pi-tui";
import { getAuthFilePath, isConfigured } from "../lib/auth-store.ts";
import {
  formatSecretSafeStatus,
  login,
  logout,
  openExternalUrl,
} from "../lib/spotify-auth.ts";
import {
  fetchCurrentlyPlaying,
  pausePlayback,
  playTrackUri,
  resumePlayback,
  skipToNext,
  skipToPrevious,
  spotifyUrlToTrackUri,
  SpotifyRateLimitError,
} from "../lib/spotify-api.ts";
import {
  toPlaybackSnapshot,
  type PlaybackSnapshot,
} from "../lib/playback-snapshot.ts";
import {
  formatPlaybackHelpMarkdown,
  playbackCommandById,
} from "../lib/playback-commands.ts";
import {
  computeBackoffDelayMs,
  computeRefreshDelayMs,
  needsDisplayProgressUpdate,
  parsePollIntervalArg,
  POLL_PRESETS_MS,
  shouldRefreshAtTrackEnd,
  hasTrackChanged,
} from "../lib/refresh-schedule.ts";
import {
  type DisplayVariant,
  DISPLAY_VARIANTS,
  parseDisplayVariant,
  type LyricsMode,
  LYRICS_MODES,
  parseLyricsMode,
  type PlaybackSource,
  parsePlaybackSource,
  REDIRECT_URI,
  resolveClientId,
  resolveDisplayVariant,
  resolveLyricsMode,
  resolvePixelated,
  resolvePlaybackSource,
  resolvePollIntervalMs,
  saveStoredClientId,
  saveStoredDisplayVariant,
  saveStoredLyricsMode,
  saveStoredPixelated,
  saveStoredPlaybackSource,
  saveStoredPollIntervalMs,
  SPOTIFY_DASHBOARD_URL,
  WIDGET_ID,
} from "../lib/spotify-config.ts";
import { fetchMacOsPlaybackSnapshot } from "../lib/macos-bridge.ts";
import { openSpotifySharePost } from "../lib/x-share.ts";
import {
  getCachedCoverArt,
  hasCachedCoverArt,
  loadCoverArt,
  renderPlaceholderArt,
} from "../lib/cover-art.ts";
import {
  getActiveLyricLines,
  getCachedLyrics,
  getLyricsCacheKey,
  hasCachedLyrics,
  loadLyrics,
} from "../lib/lyrics.ts";
import {
  effectiveProgressMs,
  renderError,
  renderIdle,
  renderNoAuth,
  renderSnapshot,
} from "../lib/widget-render.ts";
import {
  SpotifyOverlayComponent,
  DEFAULT_OVERLAY_WIDTH,
} from "../lib/overlay-card.ts";

type SetWidget = (id: string, lines: string[] | undefined) => void;
type Theme = {
  fg: (color: "accent" | "dim" | "muted" | "success" | "error", text: string) => string;
};

type WidgetCtx = {
  hasUI: boolean;
  ui: {
    notify: (msg: string, level: "info" | "warning" | "error") => void;
    setWidget: SetWidget;
    setStatus: (key: string, text: string | undefined) => void;
    theme: Theme;
    custom?: (
      factory: (tui: any, theme: any, keybindings: any, done: () => void) => any,
      options?: any,
    ) => Promise<any>;
  };
};

const COMMANDS = [
  ["login", "open Spotify Developer Dashboard, enter Client ID, OAuth PKCE login"],
  ["status", "show secret-safe Spotify auth status"],
  ["logout", "remove stored Spotify tokens"],
  ["refresh", "force playback snapshot fetch"],
  ["prev", "skip to previous track"],
  ["next", "skip to next track"],
  ["pause", "pause playback"],
  ["play", "resume playback"],
  ["help", "show playback command list for AI/user"],
  ["share", "open X compose with now playing (soccer-widget style)"],
  ["play-uri", "play a Spotify track URL or URI"],
  ["poll", "show or set active polling interval (fast, normal, relaxed, or 1000-15000ms)"],
  ["source", "cycle or set playback source (api, macos, auto)"],
  ["res", "cycle or set album cover resolution (8, 12, 16, 20, or custom 6-32)"],
  ["display", "cycle or set playback display mode (overlay, dock, both, off)"],
  ["pixelate", "toggle album cover pixelation (on: pixel art, off: unpixelated image)"],
  ["lyrics", "cycle or set overlay lyrics mode (1-line, 2-line, off)"],
] as const;

export const RESOLUTIONS = [8, 12, 16, 20] as const;
let currentArtResolution: number = 12;

const DISPLAY_TICK_MS = 1000;
const LOCAL_BRIDGE_POLL_MS = 1000;
const TRACK_END_FETCH_COOLDOWN_MS = 800;

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let displayTimer: ReturnType<typeof setInterval> | null = null;
let lastSnapshot: PlaybackSnapshot | null = null;
let lastSnapshotStale = false;
let lastTrackEndFetchAt = 0;
let rateLimitBackoffUntilMs = 0;
let widgetCtx: WidgetCtx | null = null;
let currentPollIntervalMs = resolvePollIntervalMs();
let currentPlaybackSource: PlaybackSource = resolvePlaybackSource();
let currentDisplayVariant: DisplayVariant = resolveDisplayVariant();
let currentPixelated: boolean = resolvePixelated();
let currentLyricsMode: LyricsMode = resolveLyricsMode();
let macosBridgeDisabledForSession = false;
let lastRefreshUsedLocalBridge = false;

let overlayHandle: OverlayHandle | null = null;
let overlayDone: (() => void) | null = null;
let overlayComponent: SpotifyOverlayComponent | null = null;

function isOverlayEnabled(): boolean {
  return currentDisplayVariant === "overlay" || currentDisplayVariant === "both";
}

function isDockEnabled(): boolean {
  if (currentDisplayVariant === "dock" || currentDisplayVariant === "both") return true;
  if (currentDisplayVariant === "overlay" && !overlayComponent) return true;
  return false;
}

function startOverlayIfNeeded(ctx: WidgetCtx): void {
  if (typeof ctx.ui.custom !== "function" || overlayComponent) return;
  overlayComponent = new SpotifyOverlayComponent(ctx.ui.theme, DEFAULT_OVERLAY_WIDTH);
  void ctx.ui.custom(
    (tui: any, theme: any, _keybindings: any, done: () => void) => {
      overlayDone = done;
      if (overlayComponent) {
        overlayComponent.setTui(tui);
        overlayComponent.setTheme(theme);
      }
      return overlayComponent!;
    },
    {
      overlay: true,
      overlayOptions: () => ({
        width: DEFAULT_OVERLAY_WIDTH,
        anchor: "top-right",
        nonCapturing: true,
        margin: { top: 1, right: 1 },
        visible: (w: number, h: number) =>
          w >= 80 && h >= 14 && isOverlayEnabled(),
      }),
      onHandle: (handle: OverlayHandle) => {
        overlayHandle = handle;
        if (!isOverlayEnabled()) {
          handle.setHidden(true);
        }
      },
    },
  ).catch(() => {
    overlayComponent = null;
    overlayHandle = null;
    overlayDone = null;
  });
}

function stopOverlay(): void {
  if (overlayDone) {
    try {
      overlayDone();
    } catch {
      // ignore
    }
    overlayDone = null;
  }
  overlayHandle = null;
  overlayComponent = null;
}

function clearRefreshTimer(): void {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

function clearDisplayTimer(): void {
  if (displayTimer) {
    clearInterval(displayTimer);
    displayTimer = null;
  }
}

function clearAllTimers(): void {
  clearRefreshTimer();
  clearDisplayTimer();
  stopOverlay();
  widgetCtx = null;
}

function isStaleContextError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("This extension ctx is stale");
}

/** Pushes the shared poll deadline out so neither path polls inside the throttle window. */
function noteRateLimitBackoff(retryAfterMs: number, now = Date.now()): void {
  rateLimitBackoffUntilMs = Math.max(rateLimitBackoffUntilMs, now + retryAfterMs);
}

function showText(
  ctx: { ui: { notify: (msg: string, level: "info" | "warning" | "error") => void } },
  text: string,
  level: "info" | "warning" | "error" = "info",
): void {
  const firstLine = text.split(/\r?\n/)[0] ?? text;
  ctx.ui.notify(firstLine, level);
}

function formatStatusMarkdown(): string {
  return ["### Spotify status", "", "```text", formatSecretSafeStatus(), "```"].join("\n");
}

function statusFooterText(): string | undefined {
  if (!isConfigured()) return "Spotify: not logged in";
  const line = formatSecretSafeStatus().split(/\r?\n/).find((entry) => entry.startsWith("expires:"));
  return line ? `Spotify · ${line.replace("expires: ", "expires ")}` : "Spotify · logged in";
}

async function showCommandOutput(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  kind: string,
  content: string,
  level: "info" | "warning" | "error" = "info",
): Promise<void> {
  showText(ctx, content, level);
  pi.sendMessage({ customType: "spotify-widget", content, display: true, details: { kind } });
}

function clientIdGuideText(): string {
  return [
    "Spotify Developer setup:",
    `1. Open: ${SPOTIFY_DASHBOARD_URL}`,
    "2. Create an app in the Spotify Developer Dashboard.",
    `3. Add redirect URI: ${REDIRECT_URI}`,
    "4. Copy the Client ID (Client Secret is not needed for PKCE).",
    "5. Paste the Client ID into the Pi prompt below.",
  ].join("\n");
}

async function ensureClientIdForLogin(ctx: ExtensionCommandContext): Promise<string | undefined> {
  if (!ctx.hasUI) throw new Error("Spotify login requires interactive UI. Run /spotify:login inside Pi.");
  let clientId = resolveClientId();
  if (clientId) {
    showText(ctx, "Client ID is already saved. Opening Spotify authorization in your browser.", "info");
    return clientId;
  }
  showText(ctx, clientIdGuideText(), "info");
  openExternalUrl(SPOTIFY_DASHBOARD_URL);
  const entered = await ctx.ui.input("Spotify Client ID:", "paste Client ID from Developer Dashboard");
  clientId = String(entered ?? "").trim();
  if (!clientId) {
    showText(ctx, "Spotify Client ID was not saved.", "warning");
    return undefined;
  }
  saveStoredClientId(clientId);
  showText(ctx, "Saved Spotify Client ID for pi-spotify-widget.");
  return clientId;
}

function applySnapshotToWidget(setWidget: SetWidget, theme: Theme, snapshot: PlaybackSnapshot | null, stale = false): void {
  const targetCoverUrl = (!currentPixelated && snapshot?.coverHiresUrl) ? snapshot.coverHiresUrl : snapshot?.coverUrl;
  const cachedArt = targetCoverUrl ? getCachedCoverArt(targetCoverUrl, currentArtResolution, currentPixelated) : undefined;
  if (targetCoverUrl && !hasCachedCoverArt(targetCoverUrl, currentArtResolution, currentPixelated)) {
    void loadCoverArt(targetCoverUrl, currentArtResolution, fetch, currentPixelated).then((art) => {
      if (
        art &&
        widgetCtx &&
        (lastSnapshot?.coverHiresUrl === targetCoverUrl || lastSnapshot?.coverUrl === targetCoverUrl)
      ) {
        applySnapshotToWidget((id, lines) => widgetCtx!.ui.setWidget(id, lines), widgetCtx.ui.theme, lastSnapshot, lastSnapshotStale);
      }
    });
  }
  // While cover art loads in background, render placeholder immediately so metadata updates with 0ms delay
  const coverArt = cachedArt ?? (targetCoverUrl ? renderPlaceholderArt(currentArtResolution) : undefined);

  // Trigger lyrics loading if active track and overlay is active
  if (overlayComponent && isOverlayEnabled() && currentLyricsMode !== "off" && snapshot?.track) {
    const lyricsKey = getLyricsCacheKey(snapshot);
    if (!hasCachedLyrics(lyricsKey)) {
      void loadLyrics(snapshot, fetch).then((lyrics) => {
        if (
          lyrics &&
          widgetCtx &&
          (lastSnapshot?.trackId ? lastSnapshot.trackId === snapshot.trackId : lastSnapshot?.track === snapshot.track)
        ) {
          applySnapshotToWidget((id, lines) => widgetCtx!.ui.setWidget(id, lines), widgetCtx.ui.theme, lastSnapshot, lastSnapshotStale);
        }
      });
    }
  }

  const lyricsKey = snapshot?.track ? getLyricsCacheKey(snapshot) : "";
  const cachedLyrics = lyricsKey ? getCachedLyrics(lyricsKey) : undefined;
  const progressMs = snapshot ? effectiveProgressMs(snapshot, Date.now()) : undefined;
  const lyricsCount = currentLyricsMode === "off" ? 0 : parseInt(currentLyricsMode, 10);
  const lyrics = lyricsCount > 0 ? getActiveLyricLines(cachedLyrics, progressMs, lyricsCount) : [];

  // Update floating top-right overlay if active
  if (overlayComponent) {
    overlayComponent.update(snapshot, { stale, coverArt, lyrics, maxLyricsRows: lyricsCount });
    if (overlayHandle) {
      overlayHandle.setHidden(!isOverlayEnabled());
    }
  }

  // Update dock widget if enabled, otherwise clear it
  if (isDockEnabled()) {
    if (!snapshot?.track) {
      const idle: PlaybackSnapshot = snapshot ?? { track: "", artist: "", isPlaying: false, fetchedAt: Date.now() };
      setWidget(WIDGET_ID, renderIdle(idle, theme, { stale }));
    } else {
      setWidget(WIDGET_ID, renderSnapshot(snapshot, theme, { stale, coverArt }));
    }
  } else {
    setWidget(WIDGET_ID, undefined);
  }
}

async function refreshWidget(setWidget: SetWidget, theme: Theme): Promise<void> {
  const previousSnapshot = lastSnapshot;
  const shouldTryMacOs =
    (currentPlaybackSource === "macos" || currentPlaybackSource === "auto")
    && process.platform === "darwin"
    && !macosBridgeDisabledForSession;

  if (shouldTryMacOs) {
    const local = await fetchMacOsPlaybackSnapshot();
    if (local.status === "ok") {
      lastRefreshUsedLocalBridge = true;
      lastSnapshot = local.snapshot;
      lastSnapshotStale = false;
      applySnapshotToWidget(setWidget, theme, local.snapshot);
      if (hasTrackChanged(previousSnapshot, lastSnapshot)) scheduleNextRefresh(0);
      return;
    }
    lastRefreshUsedLocalBridge = false;
    if (local.status === "unauthorized") {
      macosBridgeDisabledForSession = true;
      if (widgetCtx) showText(widgetCtx, local.message, "warning");
    }
  } else {
    lastRefreshUsedLocalBridge = false;
  }

  if (!isConfigured()) {
    lastSnapshot = null;
    lastSnapshotStale = false;
    setWidget(WIDGET_ID, renderNoAuth(theme));
    return;
  }
  try {
    const raw = await fetchCurrentlyPlaying();
    const snapshot = toPlaybackSnapshot(raw);
    if (snapshot) {
      lastSnapshot = snapshot;
      lastSnapshotStale = false;
      applySnapshotToWidget(setWidget, theme, snapshot);
    } else {
      lastSnapshot = { track: "", artist: "", isPlaying: false, fetchedAt: Date.now() };
      lastSnapshotStale = false;
      applySnapshotToWidget(setWidget, theme, lastSnapshot);
    }
  } catch (error) {
    if (error instanceof SpotifyRateLimitError) {
      const now = Date.now();
      noteRateLimitBackoff(error.retryAfterMs, now);
      scheduleNextRefresh(Math.max(
        computeRefreshDelayMs(lastSnapshot, now, currentPollIntervalMs),
        computeBackoffDelayMs(rateLimitBackoffUntilMs, now),
      ));
    }
    const message = error instanceof Error ? error.message : String(error);
    if (lastSnapshot?.track || lastSnapshot) {
      lastSnapshotStale = true;
      applySnapshotToWidget(setWidget, theme, lastSnapshot, true);
      return;
    }
    setWidget(WIDGET_ID, renderError(message, theme));
    return;
  }
  if (hasTrackChanged(previousSnapshot, lastSnapshot)) scheduleNextRefresh(0);
}

function scheduleNextRefresh(delayOverrideMs?: number): void {
  clearRefreshTimer();
  if (!widgetCtx) return;
  const now = Date.now();
  const baseDelay = lastRefreshUsedLocalBridge
    ? Math.min(LOCAL_BRIDGE_POLL_MS, currentPollIntervalMs)
    : computeRefreshDelayMs(lastSnapshot, now, currentPollIntervalMs);
  const delay = Math.max(
    delayOverrideMs ?? baseDelay,
    lastRefreshUsedLocalBridge ? 0 : computeBackoffDelayMs(rateLimitBackoffUntilMs, now),
  );
  const run = () => {
    if (!widgetCtx) return;
    void refreshWidget((id, lines) => widgetCtx!.ui.setWidget(id, lines), widgetCtx.ui.theme)
      .catch((error) => {
        if (isStaleContextError(error)) { clearRefreshTimer(); return; }
        const message = error instanceof Error ? error.message : String(error);
        try { widgetCtx?.ui.setWidget(WIDGET_ID, renderError(message, widgetCtx.ui.theme)); } catch { /* ignore */ }
      })
      .finally(() => scheduleNextRefresh());
  };
  if (delay <= 0) { run(); return; }
  refreshTimer = setTimeout(run, delay);
  refreshTimer.unref?.();
}

function resetDisplayTimer(ctx: WidgetCtx): void {
  clearDisplayTimer();
  displayTimer = setInterval(() => {
    if (!lastSnapshot) return;
    if (needsDisplayProgressUpdate(lastSnapshot)) {
      try {
        const targetCoverUrl = (!currentPixelated && lastSnapshot.coverHiresUrl) ? lastSnapshot.coverHiresUrl : lastSnapshot.coverUrl;
        const cachedArt = targetCoverUrl ? getCachedCoverArt(targetCoverUrl, currentArtResolution, currentPixelated) : undefined;
        const coverArt = cachedArt ?? (targetCoverUrl ? renderPlaceholderArt(currentArtResolution) : undefined);
        const now = Date.now();
        const progressMs = effectiveProgressMs(lastSnapshot, now);
        const lyricsKey = lastSnapshot.track ? getLyricsCacheKey(lastSnapshot) : "";
        const cachedLyrics = lyricsKey ? getCachedLyrics(lyricsKey) : undefined;
        const lyricsCount = currentLyricsMode === "off" ? 0 : parseInt(currentLyricsMode, 10);
        const lyrics = lyricsCount > 0 ? getActiveLyricLines(cachedLyrics, progressMs, lyricsCount) : [];

        if (overlayComponent) {
          overlayComponent.update(lastSnapshot, { stale: lastSnapshotStale, coverArt, lyrics, maxLyricsRows: lyricsCount });
        }
        if (isDockEnabled()) {
          ctx.ui.setWidget(WIDGET_ID, renderSnapshot(lastSnapshot, ctx.ui.theme, { stale: lastSnapshotStale, coverArt }));
        } else {
          ctx.ui.setWidget(WIDGET_ID, undefined);
        }
      } catch (error) {
        if (isStaleContextError(error)) clearDisplayTimer();
      }
    }
    if (!lastSnapshot.isPlaying || !lastSnapshot.track) return;
    if (!shouldRefreshAtTrackEnd(lastSnapshot)) return;
    const now = Date.now();
    if (computeBackoffDelayMs(rateLimitBackoffUntilMs, now) > 0) return;
    if (now - lastTrackEndFetchAt < TRACK_END_FETCH_COOLDOWN_MS) return;
    lastTrackEndFetchAt = now;
    void refreshWidget((id, lines) => ctx.ui.setWidget(id, lines), ctx.ui.theme).finally(() => scheduleNextRefresh());
  }, DISPLAY_TICK_MS);
  displayTimer.unref?.();
}

function bindWidgetContext(ctx: WidgetCtx): void {
  widgetCtx = ctx;
  currentPollIntervalMs = resolvePollIntervalMs();
  currentPlaybackSource = resolvePlaybackSource();
  currentDisplayVariant = resolveDisplayVariant();
  currentPixelated = resolvePixelated();
  currentLyricsMode = resolveLyricsMode();
  macosBridgeDisabledForSession = false;
  lastRefreshUsedLocalBridge = false;
  startOverlayIfNeeded(ctx);
  scheduleNextRefresh();
  resetDisplayTimer(ctx);
}

async function runPlaybackControl(command: "prev" | "next" | "pause" | "play"): Promise<string> {
  if (command === "prev") { await skipToPrevious(); return "Spotify: previous track."; }
  if (command === "next") { await skipToNext(); return "Spotify: next track."; }
  if (command === "pause") { await pausePlayback(); return "Spotify: paused."; }
  await resumePlayback();
  return "Spotify: resumed.";
}

/**
 * Reports a failed playback command. A 429 also moves the poll deadline the
 * refresh loop uses, so a throttled command does not get followed by a normal
 * cadence poll inside the same window. Every other error keeps its old path.
 */
function showPlaybackControlError(ctx: WidgetCtx, error: unknown): void {
  if (error instanceof SpotifyRateLimitError) {
    noteRateLimitBackoff(error.retryAfterMs);
    scheduleNextRefresh();
  }
  showText(ctx, error instanceof Error ? error.message : String(error), "warning");
}

function shareOutputMarkdown(result: { mode: "api" | "intent"; text: string; tweetUrl?: string; intentUrl?: string }): string {
  if (result.mode === "api") {
    const parts = ["### Shared on X", "", "```text", result.text, "```"];
    if (result.tweetUrl) parts.push("", `Posted: ${result.tweetUrl}`);
    return parts.join("\n");
  }
  const parts = [
    "### Share on X",
    "",
    "ブラウザで X の投稿画面を開きます。開かない場合は次の URL をクリックしてください:",
    "",
  ];
  if (result.intentUrl) parts.push(result.intentUrl, "");
  parts.push("```text", result.text, "```");
  return parts.join("\n");
}

async function handleSpotifyCommand(pi: ExtensionAPI, args: string, ctx: WidgetCtx): Promise<void> {
  const theme = ctx.ui.theme;
  const trimmed = String(args ?? "").trim();
  const [commandRaw] = trimmed.split(/\s+/).filter(Boolean);
  const command = (commandRaw ?? "").toLowerCase();

  if (command === "login") {
    try {
      const clientId = await ensureClientIdForLogin(ctx as unknown as ExtensionCommandContext);
      if (!clientId) return;
      await login({
        clientId,
        onAuthorizeUrl: (authorizeUrl) => {
          void showCommandOutput(pi, ctx as unknown as ExtensionCommandContext, "authorize-url", ["### Spotify authorization", "", authorizeUrl].join("\n"));
        },
      });
      showText(ctx, "Spotify login successful.");
      await refreshWidget((id, lines) => ctx.ui.setWidget(id, lines), theme);
      scheduleNextRefresh(0);
    } catch (error) {
      showText(ctx, `Spotify login failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
    }
    return;
  }

  if (command === "status") {
    await showCommandOutput(pi, ctx as unknown as ExtensionCommandContext, "status", formatStatusMarkdown());
    ctx.ui.setStatus("spotify", statusFooterText());
    return;
  }

  if (command === "logout") {
    const result = logout();
    if (result.removed) {
      lastSnapshot = null;
      lastSnapshotStale = false;
      ctx.ui.setWidget(WIDGET_ID, renderNoAuth(theme));
      showText(ctx, "Spotify logout complete.");
    } else {
      showText(
        ctx,
        `Spotify logout incomplete: could not remove ${getAuthFilePath()} (${result.error}). Close Pi and delete the file manually.`,
        "warning",
      );
    }
    scheduleNextRefresh();
    return;
  }

  if (command === "refresh") {
    await refreshWidget((id, lines) => ctx.ui.setWidget(id, lines), theme);
    scheduleNextRefresh();
    showText(ctx, "Spotify playback snapshot refreshed.");
    return;
  }

  if (command === "help") {
    await showCommandOutput(pi, ctx as unknown as ExtensionCommandContext, "help", formatPlaybackHelpMarkdown());
    return;
  }

  if (command === "share") {
    try {
      let snapshot = lastSnapshot;
      if (!snapshot?.track) {
        await refreshWidget((id, lines) => ctx.ui.setWidget(id, lines), theme);
        snapshot = lastSnapshot;
      }
      if (!snapshot?.track) {
        showText(ctx, "Nothing playing to share.", "warning");
        return;
      }
      const customPrefix = trimmed.slice(command.length).trim();
      const result = openSpotifySharePost(snapshot, { customPrefix: customPrefix || undefined });
      await showCommandOutput(pi, ctx as unknown as ExtensionCommandContext, "share", shareOutputMarkdown(result));
      showText(ctx, "Opening X compose. Screenshot upload is manual.");
    } catch (error) {
      showText(ctx, error instanceof Error ? error.message : String(error), "warning");
    }
    return;
  }

  if (command === "poll") {
    const arg = trimmed.slice(command.length).trim();
    if (!arg) {
      showText(
        ctx,
        `Spotify active poll interval: ${currentPollIntervalMs}ms. Presets: fast (${POLL_PRESETS_MS.fast}ms), normal (${POLL_PRESETS_MS.normal}ms), relaxed (${POLL_PRESETS_MS.relaxed}ms), or custom 1000–15000ms (e.g. /spotify:poll 2s).`,
      );
      return;
    }
    const parsed = parsePollIntervalArg(arg);
    if (parsed === null) {
      showText(
        ctx,
        "Usage: /spotify:poll <fast|normal|relaxed|1000-15000ms|1s-15s>",
        "warning",
      );
      return;
    }
    currentPollIntervalMs = saveStoredPollIntervalMs(parsed);
    scheduleNextRefresh();
    showText(ctx, `Spotify active poll interval set to ${currentPollIntervalMs}ms.`);
    return;
  }

  if (command === "source") {
    const arg = trimmed.slice(command.length).trim().toLowerCase();
    let targetSource: PlaybackSource;
    if (!arg) {
      const availableSources: PlaybackSource[] = process.platform === "darwin"
        ? ["api", "macos", "auto"]
        : ["api", "auto"];
      const idx = availableSources.indexOf(currentPlaybackSource);
      targetSource = availableSources[(idx + 1) % availableSources.length]!;
    } else {
      const parsed = parsePlaybackSource(arg);
      if (!parsed) {
        showText(ctx, "Usage: /spotify:source [api|macos|auto]", "warning");
        return;
      }
      if (parsed === "macos" && process.platform !== "darwin") {
        showText(ctx, "macOS local bridge is only available on macOS. Keeping Cloud API mode.", "warning");
        return;
      }
      targetSource = parsed;
    }

    currentPlaybackSource = saveStoredPlaybackSource(targetSource);
    macosBridgeDisabledForSession = false;
    lastRefreshUsedLocalBridge = false;
    await refreshWidget((id, lines) => ctx.ui.setWidget(id, lines), theme);
    scheduleNextRefresh();
    showText(ctx, `Spotify playback source set to: ${currentPlaybackSource}.`);
    return;
  }

  if (command === "res" || command === "resolution") {
    const arg = trimmed.slice(command.length).trim().toLowerCase().replace(/x\d+$/, "");
    const parsed = parseInt(arg, 10);
    if (!Number.isNaN(parsed) && parsed >= 6 && parsed <= 32) {
      currentArtResolution = parsed;
    } else {
      const idx = (RESOLUTIONS as readonly number[]).indexOf(currentArtResolution);
      currentArtResolution = idx >= 0 ? RESOLUTIONS[(idx + 1) % RESOLUTIONS.length]! : 12;
    }
    if (lastSnapshot) {
      applySnapshotToWidget((id, lines) => ctx.ui.setWidget(id, lines), theme, lastSnapshot, lastSnapshotStale);
    }
    showText(ctx, `Spotify cover resolution: ${currentArtResolution}x${currentArtResolution} (${Math.ceil(currentArtResolution / 2)} terminal lines)`);
    return;
  }

  if (command === "display" || command === "layout" || command === "box") {
    const arg = trimmed.slice(command.length).trim().toLowerCase();
    let targetVariant: DisplayVariant;
    if (!arg) {
      const idx = DISPLAY_VARIANTS.indexOf(currentDisplayVariant);
      targetVariant = DISPLAY_VARIANTS[(idx + 1) % DISPLAY_VARIANTS.length]!;
    } else {
      const parsed = parseDisplayVariant(arg);
      if (!parsed) {
        showText(ctx, "Usage: /spotify:display [overlay|box|dock|both|off]", "warning");
        return;
      }
      targetVariant = parsed;
    }
    currentDisplayVariant = saveStoredDisplayVariant(targetVariant);
    if (widgetCtx) {
      startOverlayIfNeeded(widgetCtx);
      if (lastSnapshot) {
        applySnapshotToWidget((id, lines) => widgetCtx!.ui.setWidget(id, lines), widgetCtx.ui.theme, lastSnapshot, lastSnapshotStale);
      }
    }
    showText(ctx, `Spotify display mode set to: ${currentDisplayVariant}.`);
    return;
  }

  if (command === "pixelate" || command === "pixelated") {
    const arg = trimmed.slice(command.length).trim().toLowerCase();
    let targetState: boolean;
    if (!arg || arg === "toggle") {
      targetState = !currentPixelated;
    } else if (arg === "off" || arg === "false" || arg === "no" || arg === "0") {
      targetState = false;
    } else if (arg === "on" || arg === "true" || arg === "yes" || arg === "1") {
      targetState = true;
    } else {
      showText(ctx, "Usage: /spotify:pixelate [on|off|toggle]", "warning");
      return;
    }
    currentPixelated = saveStoredPixelated(targetState);
    if (widgetCtx && lastSnapshot) {
      applySnapshotToWidget((id, lines) => widgetCtx!.ui.setWidget(id, lines), widgetCtx.ui.theme, lastSnapshot, lastSnapshotStale);
    }
    const caps = getCapabilities?.();
    const modeDesc = currentPixelated
      ? "on (pixel art half-blocks)"
      : (caps?.images ? "off (unpixelated terminal image)" : "off (terminal image unsupported, falling back to pixel art)");
    showText(ctx, `Spotify cover pixelation: ${modeDesc}.`);
    return;
  }

  if (command === "lyrics" || command === "lyric") {
    const arg = trimmed.slice(command.length).trim().toLowerCase();
    let targetMode: LyricsMode;
    if (!arg || arg === "toggle" || arg === "cycle") {
      const idx = LYRICS_MODES.indexOf(currentLyricsMode);
      targetMode = LYRICS_MODES[(idx + 1) % LYRICS_MODES.length]!;
    } else {
      const parsed = parseLyricsMode(arg);
      if (!parsed) {
        showText(ctx, "Usage: /spotify:lyrics [1|2|off|toggle]", "warning");
        return;
      }
      targetMode = parsed;
    }
    currentLyricsMode = saveStoredLyricsMode(targetMode);
    if (widgetCtx && lastSnapshot) {
      applySnapshotToWidget((id, lines) => widgetCtx!.ui.setWidget(id, lines), widgetCtx.ui.theme, lastSnapshot, lastSnapshotStale);
    }
    const label = currentLyricsMode === "off" ? "off" : `${currentLyricsMode}-line`;
    showText(ctx, `Spotify overlay lyrics set to: ${label}.`);
    return;
  }

  if (command === "play-uri" || command === "playuri") {
    try {
      const uriArg = trimmed.slice(command.length).trim();
      if (!uriArg) {
        showText(ctx, "Usage: /spotify:play-uri <spotify-track-url-or-uri>", "warning");
        return;
      }
      await playTrackUri(spotifyUrlToTrackUri(uriArg));
      await refreshWidget((id, lines) => ctx.ui.setWidget(id, lines), theme);
      scheduleNextRefresh(0);
      showText(ctx, "Spotify: playing requested track.");
    } catch (error) {
      showPlaybackControlError(ctx, error);
    }
    return;
  }

  const playback = playbackCommandById(command);
  if (playback) {
    try {
      showText(ctx, await runPlaybackControl(playback.id));
      await refreshWidget((id, lines) => ctx.ui.setWidget(id, lines), theme);
      scheduleNextRefresh(0);
    } catch (error) {
      showPlaybackControlError(ctx, error);
    }
    return;
  }

  showText(ctx, `Unknown Spotify command: ${command || "(empty)"}. Try /spotify:help.`, "warning");
}

export const __testing = {
  clearAllTimers,
  clearDisplayTimer,
  clearRefreshTimer,
  getLastSnapshot: () => lastSnapshot,
  refreshWidget,
  resetLastSnapshot: () => {
    lastSnapshot = null;
    lastSnapshotStale = false;
    rateLimitBackoffUntilMs = 0;
    currentPollIntervalMs = resolvePollIntervalMs();
    currentPlaybackSource = resolvePlaybackSource();
    currentDisplayVariant = resolveDisplayVariant();
    currentPixelated = resolvePixelated();
    currentLyricsMode = resolveLyricsMode();
    macosBridgeDisabledForSession = false;
    lastRefreshUsedLocalBridge = false;
    stopOverlay();
  },
  scheduleNextRefresh,
};

export default function spotifyWidgetExtension(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    currentPollIntervalMs = resolvePollIntervalMs();
    currentPlaybackSource = resolvePlaybackSource();
    currentDisplayVariant = resolveDisplayVariant();
    currentPixelated = resolvePixelated();
    currentLyricsMode = resolveLyricsMode();
    macosBridgeDisabledForSession = false;
    lastRefreshUsedLocalBridge = false;
    startOverlayIfNeeded(ctx as unknown as WidgetCtx);
    await refreshWidget((id, lines) => ctx.ui.setWidget(id, lines), ctx.ui.theme);
    bindWidgetContext(ctx as unknown as WidgetCtx);
  });
  pi.on("session_shutdown", () => clearAllTimers());
  for (const [command, description] of COMMANDS) {
    pi.registerCommand(`spotify:${command}`, {
      description: `Spotify: ${description}.`,
      handler: async (args, ctx) => {
        if (!ctx.hasUI) return;
        const suffix = String(args ?? "").trim();
        await handleSpotifyCommand(pi, suffix ? `${command} ${suffix}` : command, ctx as unknown as WidgetCtx);
      },
    });
  }
}
