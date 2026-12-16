import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function withConfigEnv(fn) {
  const tmpHome = await mkdtemp(join(tmpdir(), "pi-spotify-widget-config-"));
  const previous = {
    PI_SPOTIFY_AGENT_DIR: process.env.PI_SPOTIFY_AGENT_DIR,
    PI_SPOTIFY_CLIENT_ID: process.env.PI_SPOTIFY_CLIENT_ID,
  };

  process.env.PI_SPOTIFY_AGENT_DIR = tmpHome;
  delete process.env.PI_SPOTIFY_CLIENT_ID;

  try {
    const spotifyConfig = await import(`../lib/spotify-config.ts?dir=${encodeURIComponent(tmpHome)}&t=${Date.now()}`);
    await fn(spotifyConfig, tmpHome);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(tmpHome, { recursive: true, force: true });
  }
}

test("stored client id round-trip and resolve precedence", async () => {
  await withConfigEnv(async ({
    saveStoredClientId,
    loadStoredClientId,
    clearStoredClientId,
    resolveClientId,
    resolveClientIdSource,
    getConfigFilePath,
  }) => {
    assert.equal(loadStoredClientId(), undefined);
    assert.equal(resolveClientId(), "");
    assert.equal(resolveClientIdSource(), "missing");

    saveStoredClientId("stored-client-id");
    assert.equal(loadStoredClientId(), "stored-client-id");
    assert.equal(resolveClientId(), "stored-client-id");
    assert.equal(resolveClientIdSource(), "stored");

    const fileContents = await readFile(getConfigFilePath(), "utf8");
    assert.equal(fileContents.includes("stored-client-id"), true);

    process.env.PI_SPOTIFY_CLIENT_ID = "env-client-id";
    assert.equal(resolveClientId(), "env-client-id");
    assert.equal(resolveClientIdSource(), "environment");

    clearStoredClientId();
    assert.equal(loadStoredClientId(), undefined);
  });
});

test("requireClientId points users to /spotify:login", async () => {
  await withConfigEnv(async ({ requireClientId }) => {
    assert.throws(
      () => requireClientId(),
      /Run \/spotify:login/,
    );
  });
});

test("clearStoredClientId reports success when the config file is already absent", async () => {
  await withConfigEnv(async ({ clearStoredClientId }) => {
    assert.deepEqual(clearStoredClientId(), { removed: true });
  });
});

test("clearStoredClientId returns the OS error instead of swallowing a failed delete", async () => {
  await withConfigEnv(async ({ saveStoredClientId, clearStoredClientId, loadStoredClientId }) => {
    saveStoredClientId("stored-client-id");
    const result = clearStoredClientId(() => {
      throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
    });
    assert.equal(result.removed, false);
    assert.equal(result.error, "EBUSY");
    assert.equal(loadStoredClientId(), "stored-client-id");
  });
});

test("clearStoredClientId attempts the delete even when the file is not visible", async () => {
  // existsSync() reports false for any stat error, so it must not short-circuit the
  // delete: an access error has to reach the caller instead of reading as success.
  await withConfigEnv(async ({ clearStoredClientId, getConfigFilePath }) => {
    const attempts = [];
    const result = clearStoredClientId((file) => {
      attempts.push(file);
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    });
    assert.deepEqual(attempts, [getConfigFilePath()]);
    assert.equal(result.removed, false);
    assert.equal(result.error, "EACCES");
  });
});

test("display variant round-trip and resolve precedence", async () => {
  await withConfigEnv(async ({
    parseDisplayVariant,
    resolveDisplayVariant,
    loadStoredDisplayVariant,
    saveStoredDisplayVariant,
  }) => {
    assert.equal(parseDisplayVariant("overlay"), "overlay");
    assert.equal(parseDisplayVariant("box"), "overlay");
    assert.equal(parseDisplayVariant("DOCK"), "dock");
    assert.equal(parseDisplayVariant("Both"), "both");
    assert.equal(parseDisplayVariant("off"), "off");
    assert.equal(parseDisplayVariant("invalid"), null);

    // Default is "overlay" (box)
    assert.equal(resolveDisplayVariant({}), "overlay");

    // Stored config round-trip
    assert.equal(loadStoredDisplayVariant(), undefined);
    saveStoredDisplayVariant("dock");
    assert.equal(loadStoredDisplayVariant(), "dock");
    assert.equal(resolveDisplayVariant({}), "dock");

    // Environment variable override
    assert.equal(resolveDisplayVariant({ PI_SPOTIFY_DISPLAY: "both" }), "both");
    assert.equal(resolveDisplayVariant({ PI_SPOTIFY_DISPLAY: "off" }), "off");
  });
});

test("pixelated config round-trip and resolve precedence", async () => {
  await withConfigEnv(async ({
    resolvePixelated,
    loadStoredPixelated,
    saveStoredPixelated,
  }) => {
    // Default is true (pixelated retro art)
    assert.equal(resolvePixelated({}), true);

    // Stored config round-trip
    assert.equal(loadStoredPixelated(), undefined);
    saveStoredPixelated(false);
    assert.equal(loadStoredPixelated(), false);
    assert.equal(resolvePixelated({}), false);

    saveStoredPixelated(true);
    assert.equal(loadStoredPixelated(), true);
    assert.equal(resolvePixelated({}), true);

    // Environment variable overrides
    assert.equal(resolvePixelated({ PI_SPOTIFY_PIXELATE: "off" }), false);
    assert.equal(resolvePixelated({ PI_SPOTIFY_PIXELATE: "false" }), false);
    assert.equal(resolvePixelated({ PI_SPOTIFY_PIXELATE: "0" }), false);
    assert.equal(resolvePixelated({ PI_SPOTIFY_PIXELATE: "on" }), true);
  });
});

test("lyrics mode config round-trip and resolve precedence", async () => {
  await withConfigEnv(async ({
    parseLyricsMode,
    resolveLyricsMode,
    loadStoredLyricsMode,
    saveStoredLyricsMode,
  }) => {
    assert.equal(parseLyricsMode("1"), "1");
    assert.equal(parseLyricsMode("1-line"), "1");
    assert.equal(parseLyricsMode("2"), "2");
    assert.equal(parseLyricsMode("2-line"), "2");
    assert.equal(parseLyricsMode("off"), "off");
    assert.equal(parseLyricsMode("none"), "off");
    assert.equal(parseLyricsMode("invalid"), null);

    // Default is "2" (2-line)
    assert.equal(resolveLyricsMode({}), "2");

    // Stored config round-trip
    assert.equal(loadStoredLyricsMode(), undefined);
    saveStoredLyricsMode("1");
    assert.equal(loadStoredLyricsMode(), "1");
    assert.equal(resolveLyricsMode({}), "1");

    saveStoredLyricsMode("off");
    assert.equal(loadStoredLyricsMode(), "off");
    assert.equal(resolveLyricsMode({}), "off");

    // Environment variable overrides
    assert.equal(resolveLyricsMode({ PI_SPOTIFY_LYRICS: "2" }), "2");
    assert.equal(resolveLyricsMode({ PI_SPOTIFY_LYRICS: "off" }), "off");
  });
});
