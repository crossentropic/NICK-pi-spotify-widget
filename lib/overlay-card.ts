import type { Component } from "@earendil-works/pi-tui";
import type { PlaybackSnapshot } from "./playback-snapshot.ts";
import {
  displayWidth,
  renderProgressLine,
  truncate,
} from "./widget-render.ts";

export type ThemeColor = "accent" | "dim" | "muted" | "success" | "error" | "border";

export interface OverlayTheme {
  fg: (color: ThemeColor, text: string) => string;
}

export const defaultOverlayTheme: OverlayTheme = {
  fg: (_color, text) => text,
};

export const DEFAULT_OVERLAY_WIDTH = 44;
export const MIN_OVERLAY_WIDTH = 32;

export interface OverlayCardOptions {
  width?: number;
  coverArt?: string[];
  now?: number;
  stale?: boolean;
  lyrics?: string[];
  sourceHint?: string;
}

function padLine(content: string, targetWidth: number): string {
  const vis = displayWidth(content);
  if (vis >= targetWidth) return content;
  return content + " ".repeat(targetWidth - vis);
}

/**
 * Renders a self-contained, rectangular Now Playing card suitable for compositing
 * as a floating top-right overlay over terminal content.
 * Every line has an identical visual width so it cleanly occludes background text.
 */
export function renderOverlayCard(
  snapshot: PlaybackSnapshot | null,
  theme: OverlayTheme = defaultOverlayTheme,
  options?: OverlayCardOptions,
): string[] {
  const width = Math.max(MIN_OVERLAY_WIDTH, options?.width ?? DEFAULT_OVERLAY_WIDTH);
  const innerW = width - 2; // excluding left and right border chars (│)
  const contentW = innerW - 2; // excluding 1-space padding on each side: │ content │
  const now = options?.now ?? Date.now();
  const stale = options?.stale ?? false;

  const lines: string[] = [];

  // 1. Idle / stopped / no track state
  if (!snapshot || !snapshot.track) {
    const titleText = "♫ Spotify";
    const fillCount = Math.max(0, innerW - displayWidth(titleText) - 3);
    lines.push(
      theme.fg("border", "╭─ ") +
      theme.fg("accent", titleText) +
      theme.fg("border", " " + "─".repeat(fillCount) + "╮"),
    );

    const idleText = `♫ Nothing playing${stale ? " (stale)" : ""}`;
    const row = padLine(theme.fg("dim", idleText), contentW);
    lines.push(theme.fg("border", "│ ") + row + theme.fg("border", " │"));

    lines.push(theme.fg("border", "╰" + "─".repeat(innerW) + "╯"));
    return lines;
  }

  // 2. Active playback state
  const icon = snapshot.isPlaying ? "▶" : "⏸";
  const headerBadge = `♫ ${icon} Spotify`;
  const headerFill = Math.max(0, innerW - displayWidth(headerBadge) - 3);

  lines.push(
    theme.fg("border", "╭─ ") +
    theme.fg("accent", headerBadge) +
    theme.fg("border", " " + "─".repeat(headerFill) + "╮"),
  );

  const artLines = options?.coverArt && options.coverArt.length > 0 ? options.coverArt : null;
  const artWidth = artLines ? displayWidth(artLines[0]!) : 0;
  const gap = artLines ? 2 : 0;
  const textW = Math.max(10, contentW - artWidth - gap);

  // Compute text column lines
  const barWidth = Math.max(6, Math.min(14, textW - 14));
  const track = truncate(snapshot.track, textW);
  const artist = truncate(snapshot.artist, textW);
  const album = snapshot.album ? truncate(snapshot.album, textW) : "";
  const progressLine = renderProgressLine(snapshot, now, barWidth);
  const staleHint = stale ? theme.fg("dim", "(stale)") : "";

  const textLines: string[] = [
    theme.fg("accent", track),
    theme.fg("muted", artist),
  ];

  if (album) {
    textLines.push(theme.fg("dim", album));
  }
  if (progressLine) {
    textLines.push(theme.fg("muted", progressLine));
  }
  if (staleHint && textLines.length < (artLines ? artLines.length : 4)) {
    textLines.push(staleHint);
  }

  // Combine cover art and text column side-by-side
  const numRows = Math.max(artLines ? artLines.length : 0, textLines.length);

  for (let r = 0; r < numRows; r += 1) {
    const art = artLines ? (artLines[r] ?? " ".repeat(artWidth)) : "";
    const text = textLines[r] ?? "";
    const combined = art ? `${art}${" ".repeat(gap)}${text}` : text;
    const row = padLine(combined, contentW);
    lines.push(theme.fg("border", "│ ") + row + theme.fg("border", " │"));
  }

  // 3. Optional lyrics section (for current/future lyrics support)
  if (Array.isArray(options?.lyrics) && options.lyrics.length > 0) {
    lines.push(theme.fg("border", "├" + "─".repeat(innerW) + "┤"));
    for (const lyricLine of options.lyrics) {
      const truncatedLyric = truncate(lyricLine, contentW);
      const row = padLine(theme.fg("dim", truncatedLyric), contentW);
      lines.push(theme.fg("border", "│ ") + row + theme.fg("border", " │"));
    }
  }

  // 4. Bottom border
  lines.push(theme.fg("border", "╰" + "─".repeat(innerW) + "╯"));

  return lines;
}

export interface TuiRequestRenderer {
  requestRender: () => void;
}

/**
 * Pi TUI Component that renders the Spotify Now Playing overlay box.
 */
export class SpotifyOverlayComponent implements Component {
  readonly width: number;
  private snapshot: PlaybackSnapshot | null = null;
  private coverArt: string[] | undefined = undefined;
  private lyrics: string[] | undefined = undefined;
  private stale = false;
  private sourceHint: string | undefined = undefined;
  private theme: OverlayTheme;
  private tui: TuiRequestRenderer | null = null;
  private cachedLines: readonly string[] | null = null;

  constructor(theme: OverlayTheme = defaultOverlayTheme, width = DEFAULT_OVERLAY_WIDTH, tui?: TuiRequestRenderer) {
    this.theme = theme;
    this.width = width;
    this.tui = tui ?? null;
  }

  setTui(tui: TuiRequestRenderer | null): void {
    this.tui = tui;
  }

  setTheme(theme: OverlayTheme): void {
    this.theme = theme;
    this.invalidate();
  }

  update(
    snapshot: PlaybackSnapshot | null,
    options?: {
      stale?: boolean;
      coverArt?: string[];
      lyrics?: string[];
      sourceHint?: string;
    },
  ): void {
    this.snapshot = snapshot;
    this.stale = options?.stale ?? false;
    this.coverArt = options?.coverArt;
    if (options?.lyrics !== undefined) this.lyrics = options.lyrics;
    if (options?.sourceHint !== undefined) this.sourceHint = options.sourceHint;
    this.invalidate();
    this.tui?.requestRender();
  }

  invalidate(): void {
    this.cachedLines = null;
  }

  render(width: number): readonly string[] {
    if (this.cachedLines) return this.cachedLines;
    const targetWidth = Math.max(MIN_OVERLAY_WIDTH, width || this.width);
    const lines = renderOverlayCard(this.snapshot, this.theme, {
      width: targetWidth,
      coverArt: this.coverArt,
      stale: this.stale,
      lyrics: this.lyrics,
      sourceHint: this.sourceHint,
    });
    this.cachedLines = lines;
    return lines;
  }
}
