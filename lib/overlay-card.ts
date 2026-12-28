import type { Component } from "@earendil-works/pi-tui";
import type { PlaybackSnapshot } from "./playback-snapshot.ts";
import {
  displayWidth,
  renderProgressLine,
  stripAnsi,
  stripImageSequences,
  truncate,
} from "./widget-render.ts";

export type ThemeColor = "accent" | "dim" | "muted" | "success" | "error" | "border";

export interface OverlayTheme {
  fg: (color: ThemeColor, text: string) => string;
}

export const defaultOverlayTheme: OverlayTheme = {
  fg: (_color, text) => text,
};

export function adaptOverlayTheme(theme: OverlayTheme | { fg: (color: any, text: string) => string }): OverlayTheme {
  return {
    fg: (color: ThemeColor, text: string) => {
      if (color === "border") return theme.fg("dim", text);
      return theme.fg(color, text);
    },
  };
}

export const DEFAULT_OVERLAY_WIDTH = 46;
export const MIN_OVERLAY_WIDTH = 28;

export interface OverlayCardOptions {
  width?: number;
  coverArt?: string[];
  now?: number;
  stale?: boolean;
  lyrics?: string[];
  maxLyricsRows?: number;
  sourceHint?: string;
}

export function visualWidth(text: string): number {
  return displayWidth(stripImageSequences(stripAnsi(text)));
}

/**
 * Wraps a long text string across two lines at whitespace boundaries where possible.
 */
export function wrapIntoTwoLines(text: string, maxWidth: number): [string, string] {
  const words = text.split(/\s+/);
  let line1 = "";
  let i = 0;

  for (; i < words.length; i += 1) {
    const word = words[i]!;
    const candidate = line1 ? `${line1} ${word}` : word;
    if (visualWidth(candidate) <= maxWidth) {
      line1 = candidate;
    } else {
      break;
    }
  }

  if (!line1 && words.length > 0) {
    const firstWord = words[0]!;
    line1 = truncate(firstWord, maxWidth).replace(/\.\.\.$/, "");
    const remainder = firstWord.slice(line1.length);
    const restWords = [remainder, ...words.slice(1)].filter(Boolean).join(" ");
    return [line1, truncate(restWords, maxWidth)];
  }

  const line2 = truncate(words.slice(i).join(" "), maxWidth);
  return [line1, line2];
}

function padLine(content: string, targetWidth: number): string {
  const vis = visualWidth(content);
  if (vis >= targetWidth) return content;
  return content + " ".repeat(targetWidth - vis);
}

/**
 * Renders a self-contained, bordered rectangular Now Playing card suitable for
 * compositing as a floating top-right overlay over terminal content.
 * Uses ANSI-aware width measurement so Truecolor half-block cover art and styled
 * text align flush with the outer border with no stray internal lines.
 */
export function renderOverlayCard(
  snapshot: PlaybackSnapshot | null,
  theme: OverlayTheme = defaultOverlayTheme,
  options?: OverlayCardOptions,
): string[] {
  const width = Math.max(MIN_OVERLAY_WIDTH, options?.width ?? DEFAULT_OVERLAY_WIDTH);
  const innerW = width - 2; // inside outer left/right border chars (│)
  const contentW = innerW - 2; // 1-space inner padding on left and right: │ content │
  const now = options?.now ?? Date.now();
  const stale = options?.stale ?? false;

  const lines: string[] = [];

  // 1. Idle / stopped / no track state
  if (!snapshot || !snapshot.track) {
    const titleText = "♫ Spotify";
    const fillCount = Math.max(0, innerW - visualWidth(titleText) - 3);
    lines.push(
      theme.fg("border", "╭─ ") +
      theme.fg("accent", titleText) +
      theme.fg("border", " " + "─".repeat(fillCount) + "╮"),
    );

    const idleText = `♫ Nothing playing${stale ? " (stale)" : ""}`;
    const row = padLine(theme.fg("dim", truncate(idleText, contentW)), contentW);
    lines.push(theme.fg("border", "│ ") + row + theme.fg("border", " │"));

    lines.push(theme.fg("border", "╰" + "─".repeat(innerW) + "╯"));
    return lines;
  }

  // 2. Active playback state
  const icon = snapshot.isPlaying ? "▶" : "⏸";
  const headerBadge = `♫ ${icon} Spotify`;
  const headerFill = Math.max(0, innerW - visualWidth(headerBadge) - 3);

  lines.push(
    theme.fg("border", "╭─ ") +
    theme.fg("accent", headerBadge) +
    theme.fg("border", " " + "─".repeat(headerFill) + "╮"),
  );

  const artLines = options?.coverArt && options.coverArt.length > 0 ? options.coverArt : null;
  const artWidth = artLines ? visualWidth(artLines[0]!) : 0;
  const gap = artLines ? 1 : 0;
  const textW = Math.max(8, contentW - artWidth - gap);

  // Compute text column lines with full remaining width
  const track = truncate(snapshot.track, textW);
  const artist = truncate(snapshot.artist, textW);
  const album = snapshot.album ? truncate(snapshot.album, textW) : "";

  const barWidth = Math.max(4, Math.min(18, textW - 11));
  const rawProgress = renderProgressLine(snapshot, now, barWidth);
  const progressLine = rawProgress ? truncate(rawProgress, textW) : "";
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

  // Combine cover art and text column side-by-side inside outer border
  const numRows = Math.max(artLines ? artLines.length : 0, textLines.length);

  for (let r = 0; r < numRows; r += 1) {
    const art = artLines ? (artLines[r] ?? " ".repeat(artWidth)) : "";
    const text = textLines[r] ?? "";
    const combined = art ? `${art}${" ".repeat(gap)}${text}` : text;
    const row = padLine(combined, contentW);
    lines.push(theme.fg("border", "│ ") + row + theme.fg("border", " │"));
  }

  // 3. Optional lyrics section (spaced cleanly without internal divider lines)
  const rawLyrics = (options?.lyrics ?? []).filter((l) => Boolean(l && l.trim()));
  const maxRows = options?.maxLyricsRows ?? 2;
  if (rawLyrics.length > 0 && maxRows > 0) {
    const currentLine = rawLyrics[0]!;
    const nextLine = rawLyrics[1];

    const rowsToRender: { text: string; color: ThemeColor }[] = [];

    if (maxRows >= 2 && visualWidth(currentLine) > contentW) {
      // Current line is too long for 1 row: wrap and fill second row with rest of current line
      const [part1, part2] = wrapIntoTwoLines(currentLine, contentW);
      rowsToRender.push({ text: part1, color: "accent" });
      if (part2) {
        rowsToRender.push({ text: part2, color: "accent" });
      }
    } else {
      // Current line fits in 1 row (or single-row mode)
      rowsToRender.push({ text: truncate(currentLine, contentW), color: "accent" });
      if (maxRows >= 2 && nextLine) {
        rowsToRender.push({ text: truncate(nextLine, contentW), color: "dim" });
      }
    }

    // Do not insert an extra blank spacer row before lyrics, keeping the card
    // compact even in terminals with taller font line spacing (e.g. Ghostty).
    for (const rowItem of rowsToRender) {
      const row = padLine(theme.fg(rowItem.color, rowItem.text), contentW);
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
  private maxLyricsRows = 2;
  private stale = false;
  private sourceHint: string | undefined = undefined;
  private theme: OverlayTheme;
  private tui: TuiRequestRenderer | null = null;
  private cachedLines: readonly string[] | null = null;

  constructor(
    theme: OverlayTheme | { fg: (color: any, text: string) => string } = defaultOverlayTheme,
    width = DEFAULT_OVERLAY_WIDTH,
    tui?: TuiRequestRenderer,
  ) {
    this.theme = adaptOverlayTheme(theme);
    this.width = width;
    this.tui = tui ?? null;
  }

  setTui(tui: TuiRequestRenderer | null): void {
    this.tui = tui;
  }

  setTheme(theme: OverlayTheme | { fg: (color: any, text: string) => string }): void {
    this.theme = adaptOverlayTheme(theme);
    this.invalidate();
  }

  update(
    snapshot: PlaybackSnapshot | null,
    options?: {
      stale?: boolean;
      coverArt?: string[];
      lyrics?: string[];
      maxLyricsRows?: number;
      sourceHint?: string;
    },
  ): void {
    this.snapshot = snapshot;
    this.stale = options?.stale ?? false;
    this.coverArt = options?.coverArt;
    if (options?.lyrics !== undefined) this.lyrics = options.lyrics;
    if (options?.maxLyricsRows !== undefined) this.maxLyricsRows = options.maxLyricsRows;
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
      maxLyricsRows: this.maxLyricsRows,
      sourceHint: this.sourceHint,
    });
    this.cachedLines = lines;
    return lines;
  }
}
