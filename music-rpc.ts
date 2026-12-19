#!/usr/bin/env deno run --allow-env --allow-run --allow-net --allow-read --allow-write --unstable-kv
import { Activity, ActivityType, Client } from "./discord.ts";
import { run } from "./jxa.ts";

//#region RPC
class AppleMusicDiscordRPC {
  static readonly CLIENT_IDS: Record<iTunesAppName, string> = {
    iTunes: "979297966739300416",
    Music: "773825528921849856",
  };
  // Increment after TrackExtras or lookup logic updates.
  static readonly KV_VERSION = 4;

  /**
   * @private Use `AppleMusicDiscordRPC.create()` instead.
   */
  constructor(
    private readonly appName: iTunesAppName,
    private readonly rpc: Client,
    private readonly kv: Deno.Kv,
    private readonly defaultTimeout: number = 15 * 1000,
  ) {}

  async run(): Promise<void> {
    while (true) {
      try {
        await this.setActivityLoop();
      } catch (err) {
        console.error(err);
      }
      console.log("Reconnecting in %dms", this.defaultTimeout);
      await sleep(this.defaultTimeout);
    }
  }

  tryCloseRPC(): void {
    if (this.rpc.ipc) {
      console.log("Attempting to close connection to Discord RPC");
      try {
        this.rpc.close();
      } finally {
        console.log("Connection to Discord RPC closed");
        this.rpc.ipc = undefined;
      }
    }
  }

  async setActivityLoop(): Promise<void> {
    const discordRunning = await isDiscordRunning();
    if (!discordRunning) {
      console.log("No Discord client is running");
      return;
    }
    try {
      await this.rpc.connect();
      console.log("Connected to Discord RPC");
      while (true) {
        const timeout = await this.setActivity();
        console.log("Next setActivity in %dms", timeout);
        await sleep(timeout);
      }
    } finally {
      // Ensure the connection is properly closed
      this.tryCloseRPC();
    }
  }

  async setActivity(): Promise<number> {
    const status = await getMusicStatus(this.appName);
    console.log("status:", status);

    if (!status.running) {
      await this.rpc.clearActivity();
      return this.defaultTimeout;
    }

    switch (status.state) {
      case "playing": {
        const { activity, delta } = await this.getPlayingActivity(
          status.properties!,
        );
        await this.rpc.setActivity(activity);
        return Math.min(
          (delta ?? this.defaultTimeout) + 1000,
          this.defaultTimeout,
        );
      }

      case "paused":
      case "stopped": {
        await this.rpc.clearActivity();
        return this.defaultTimeout;
      }

      default:
        throw new Error(`Unknown state: ${status.state}`);
    }
  }

  async getPlayingActivity(
    properties: iTunesProperties,
  ): Promise<{ activity: Activity; delta?: number }> {
    console.log("properties:", properties);

    let delta, start, end;
    if (properties.duration) {
      delta = (properties.duration - properties.playerPosition) * 1000;
      start = Math.ceil(Date.now() - properties.playerPosition * 1000);
      end = Math.ceil(Date.now() + delta);
    }

    const activity: Activity = {
      type: ActivityType.Listening,
      details: AppleMusicDiscordRPC.ensureValidStringLength(properties.name),
      timestamps: { start, end },
    };

    if (properties.artist) {
      activity.status_display_type = 1;
      activity.state = AppleMusicDiscordRPC.ensureValidStringLength(
        properties.artist,
      );
    }

    if (properties.album) {
      const extras = await this.cachedTrackExtras(properties);
      console.log("extras:", extras);

      activity.details_url = AppleMusicDiscordRPC.validActivityUrl(
        extras.trackViewUrl,
      );
      activity.state_url = AppleMusicDiscordRPC.validActivityUrl(
        extras.artistViewUrl,
      );

      activity.assets = {
        large_image: extras.artworkUrl,
        large_text: AppleMusicDiscordRPC.ensureValidStringLength(
          properties.album,
        ),
        large_url: AppleMusicDiscordRPC.validActivityUrl(
          extras.collectionViewUrl,
        ),
      };

      const buttons: NonNullable<Activity["buttons"]> = [];

      const spotifyQuery = encodeURIComponent(
        `artist:${properties.artist} track:${properties.name}`,
      );
      const spotifyUrl = `https://open.spotify.com/search/${spotifyQuery}?si`;
      if (spotifyUrl.length <= 512) {
        buttons.push({ label: "Search on Spotify", url: spotifyUrl });
      }

      if (buttons.length > 0) {
        activity.buttons = buttons;
      }
    }

    return { activity, delta };
  }

  async cachedTrackExtras(properties: iTunesProperties): Promise<TrackExtras> {
    const cacheId = properties.persistentID;
    const entry = await this.kv.get<TrackExtras>(["extras", cacheId]);
    let extras = entry.value;
    if (!extras || (extras.expiresAt && extras.expiresAt < Date.now())) {
      extras = await fetchTrackExtras(this.appName, properties);
      await this.kv.set(["extras", cacheId], extras);
    }
    return extras;
  }

  static async create(
    ...opts: ConstructorParameters<typeof this> extends
      [unknown, unknown, unknown, ...infer T] ? T : never
  ): Promise<AppleMusicDiscordRPC> {
    const macOSVersion = await this.getMacOSVersion();
    const appName: iTunesAppName = macOSVersion >= 10.15 ? "Music" : "iTunes";
    const rpc = new Client({ id: this.CLIENT_IDS[appName] });
    const kv = await Deno.openKv(`cache_v${this.KV_VERSION}.sqlite3`);
    return new this(appName, rpc, kv, ...opts);
  }

  static async getMacOSVersion(): Promise<number> {
    const cmd = new Deno.Command("sw_vers", { args: ["-productVersion"] });
    const output = await cmd.output();
    const decoded = new TextDecoder().decode(output.stdout);
    const version = parseFloat(decoded.match(/\d+\.\d+/)![0]);
    return version;
  }

  static validActivityUrl(url: string | undefined): string | undefined {
    return url && url.length <= 256 ? url : undefined;
  }

  static ensureValidStringLength(
    value: string,
    minLength = 2,
    maxLength = 128,
  ): string {
    if (value.length < minLength) {
      return value.padEnd(minLength);
    } else if (value.length > maxLength) {
      return `${value.slice(0, maxLength - 3)}...`;
    } else {
      return value;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
//#endregion

//#region JXA
// deno-lint-ignore no-explicit-any
declare const Application: (name: string) => any;

function isDiscordRunning(): Promise<boolean> {
  return run((clientNames: string[]) => {
    const systemEvents = Application("System Events");
    return clientNames.some((clientName) =>
      systemEvents.processes[clientName]?.exists()
    );
  }, ["Discord", "Discord PTB", "Discord Canary", "Vesktop", "Equibop"]);
}

function getMusicStatus(
  appName: iTunesAppName,
): Promise<iTunesStatus> {
  return run((appName: iTunesAppName) => {
    const app = Application(appName) as unknown as iTunes;

    // Music's AppleScript is slow to error out when the app is not running,
    // so check the process first via System Events.
    if (!Application("System Events").processes[appName].exists()) {
      return { running: false, state: "stopped", properties: undefined };
    }

    const state = app.playerState();
    if (state !== "playing") {
      return { running: true, state, properties: undefined };
    }

    return {
      running: true,
      state,
      properties: {
        ...app.currentTrack().properties(),
        playerPosition: app.playerPosition(),
      },
    };
  }, appName);
}

async function getAlbumArtwork(
  appName: iTunesAppName,
): Promise<Blob | undefined> {
  const rawData = await run((appName: iTunesAppName) => {
    const music = Application(appName) as unknown as iTunes;
    return music.currentTrack().artworks[0].rawData();
  }, appName);

  const dataStr = String(rawData);
  const hexMatch = dataStr.match(/\$([0-9A-Fa-f]+)\$/);
  if (!hexMatch) {
    return undefined;
  }

  // Convert hex string to Uint8Array
  const hexString = hexMatch[1];
  const length = hexString.length;
  const data = new Uint8Array(length / 2);
  for (let i = 0; i < length; i += 2) {
    data[i / 2] = parseInt(hexString.substring(i, i + 2), 16);
  }

  // Detect image format from magic bytes
  let mimeType: string;
  if (data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF) {
    mimeType = "image/jpeg";
  } else if (
    data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4E && data[3] === 0x47
  ) {
    mimeType = "image/png";
  } else if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) {
    mimeType = "image/gif";
  } else if (data[0] === 0x42 && data[1] === 0x4D) {
    mimeType = "image/bmp";
  } else {
    return undefined;
  }

  return new Blob([data], { type: mimeType });
}
//#endregion

//#region Extras
const ITUNES_STOREFRONTS = ["US", "JP"] as const;
type iTunesCountry = typeof ITUNES_STOREFRONTS[number];

async function fetchTrackExtras(
  appName: iTunesAppName,
  properties: iTunesProperties,
): Promise<TrackExtras> {
  // The artist and album search checks both, so try it before the looser
  // combined search, which can pick covers and tribute albums.
  let result: iTunesSearchResult | undefined;
  for (const mode of ["artist-album", "artist-track", "track-only"] as const) {
    for (const country of ITUNES_STOREFRONTS) {
      try {
        result = await iTunesSearch(properties, country, mode);
      } catch (err) {
        console.error("Failed to search iTunes %s (%s):", mode, country, err);
      }
      if (result) break;
    }
    if (result) break;
  }

  // If no results and album has parenthetical suffix, retry without it
  // e.g. "Album (Deluxe Edition)" -> "Album"
  if (!result && properties.album.match(/\(.*\)$/)) {
    return fetchTrackExtras(appName, {
      ...properties,
      album: properties.album.replace(/\(.*\)$/, "").trim(),
    });
  }

  const extras: TrackExtras = {
    artworkUrl: result?.artworkUrl100,
    artistViewUrl: result?.artistViewUrl,
    collectionViewUrl: result?.collectionViewUrl,
    trackViewUrl: result?.trackViewUrl,
  };

  if (!extras.artworkUrl) {
    const uploaded = await uploadedLocalArtworkUrl(appName);
    extras.artworkUrl = uploaded?.url;
    extras.expiresAt = uploaded?.expiresAt;
  }

  // Don't cache a miss forever: retry the lookup later.
  if (!extras.artworkUrl) {
    extras.expiresAt = Date.now() + 60 * 60 * 1000; // 1 hour
  }

  return extras;
}

async function iTunesSearch(
  properties: iTunesProperties,
  country: iTunesCountry,
  mode: "artist-album" | "artist-track" | "track-only",
): Promise<iTunesSearchResult | undefined> {
  const { name, artist, album, albumArtist } = properties;
  const searchArtist = albumArtist?.trim() || artist;
  const term =
    (mode === "artist-album"
      ? `${searchArtist} ${album}`
      : mode === "artist-track"
      ? `${name} ${searchArtist}`
      : name).normalize("NFKC");
  const params = new URLSearchParams({
    media: "music",
    entity: "song",
    term,
    country,
  });
  const url = `https://itunes.apple.com/search?${params}`;
  console.log("iTunes search", url);

  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const resp = await fetch(url);
    if (resp.ok) {
      const json = await resp.json() as iTunesSearchResponse;
      const match = mode === "artist-album"
        ? findMatchingAlbum(properties, json)
        : findMatchingResult(properties, json);
      console.log(
        "iTunes results (%s, %s): %d, accepted: %s",
        mode,
        country,
        json.resultCount,
        Boolean(match),
      );
      if (!match && json.resultCount > 0) {
        console.log(
          "iTunes rejected: album=%d, title=%d, duration=%d",
          json.results.filter((r) => !albumMatches(properties, r)).length,
          json.results.filter((r) =>
            normalizeTrackName(r.trackName) !==
              normalizeTrackName(properties.name)
          ).length,
          json.results.filter((r) => !durationMatches(properties, r)).length,
        );
      }
      return match;
    }
    console.error(
      "Failed to fetch from iTunes API: %s %s",
      resp.statusText,
      url,
    );
    await resp.body?.cancel();
    if (attempt < attempts) {
      await sleep(200);
    }
  }
}

// Search the artist and album, keeping only results whose album name matches
// exactly and whose artist contains the track's artist.
function findMatchingAlbum(
  properties: iTunesProperties,
  json: iTunesSearchResponse,
): iTunesSearchResult | undefined {
  const artist = normalizeTrackName(
    properties.albumArtist?.trim() || properties.artist,
  );
  const hits = json.results.filter(
    (r) =>
      albumMatches(properties, r) &&
      normalizeTrackName(r.artistName).includes(artist),
  );
  if (new Set(hits.map((r) => r.collectionId)).size !== 1) {
    return undefined;
  }
  return hits.find((r) => trackMatches(properties, r)) ?? albumResult(hits[0]);
}

// Song results' collectionViewUrl selects that song (?i=); drop it so the
// links open the album rather than a different track.
function albumResult(r: iTunesSearchResult): iTunesSearchResult {
  const url = new URL(r.collectionViewUrl);
  url.searchParams.delete("i");
  return { ...r, collectionViewUrl: url.href, trackViewUrl: url.href };
}

function findMatchingResult(
  properties: iTunesProperties,
  json: iTunesSearchResponse | undefined,
): iTunesSearchResult | undefined {
  if (!json || json.resultCount === 0) {
    return undefined;
  }
  return json.results.find(
    (r) => albumMatches(properties, r) && trackMatches(properties, r),
  );
}

function trackMatches(
  properties: iTunesProperties,
  result: iTunesSearchResult,
): boolean {
  return normalizeTrackName(result.trackName) ===
      normalizeTrackName(properties.name) &&
    durationMatches(properties, result);
}

function normalizeTrackName(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function albumMatches(
  properties: iTunesProperties,
  result: iTunesSearchResult,
): boolean {
  const normalize = (name: string) =>
    normalizeTrackName(name).replace(/\s+-\s+(ep|single)$/, "");
  return normalize(properties.album) === normalize(result.collectionName);
}

// Cover and tribute albums can contain both the album and the track name
// (e.g. "MCP Performs the 1975: A Brief Inquiry Into Online Relationships");
// their tracks rarely have the same length as the playing one.
function durationMatches(
  { duration }: iTunesProperties,
  { trackTimeMillis }: iTunesSearchResult,
): boolean {
  if (!duration || !trackTimeMillis) {
    return true;
  }
  return Math.abs(trackTimeMillis / 1000 - duration) <= 5;
}

async function uploadedLocalArtworkUrl(
  appName: iTunesAppName,
): Promise<{ url: string; expiresAt: number } | undefined> {
  try {
    const localArtwork = await getAlbumArtwork(appName);
    if (!localArtwork) {
      return undefined;
    }
    return await litterboxUpload(localArtwork);
  } catch (err) {
    console.error("Failed to retrieve or upload local artwork:", err);
    return undefined;
  }
}

async function litterboxUpload(
  blob: Blob,
): Promise<{ url: string; expiresAt: number }> {
  const formData = new FormData();
  formData.append("reqtype", "fileupload");
  formData.append("time", "1h");
  formData.append(
    "fileToUpload",
    blob,
    `artwork.${blob.type.replace("image/", "")}`,
  );
  const response = await fetch(
    "https://litterbox.catbox.moe/resources/internals/api.php",
    {
      method: "POST",
      body: formData,
    },
  );
  if (!response.ok) {
    throw new Error(`Failed to upload to catbox.moe: ${response.statusText}`);
  }
  const url = await response.text();
  const expiresAt = Date.now() + 60 * 60 * 1000;
  return { url: url.trim(), expiresAt };
}
//#endregion

//#region TypeScript
type iTunesAppName = "iTunes" | "Music";

interface iTunes {
  playerState(): string;
  playerPosition(): number;
  currentTrack(): {
    properties(): iTunesProperties;
    artworks: { [0]: { rawData(): string } };
  };
}

interface iTunesStatus {
  running: boolean;
  state: string;
  properties?: iTunesProperties;
}

interface iTunesProperties {
  persistentID: string;
  name: string;
  artist: string;
  albumArtist?: string;
  album: string;
  year: number;
  duration?: number;
  playerPosition: number;
}

interface TrackExtras {
  artworkUrl?: string;
  artistViewUrl?: string;
  collectionViewUrl?: string;
  trackViewUrl?: string;
  expiresAt?: number;
}

interface iTunesSearchResponse {
  resultCount: number;
  results: iTunesSearchResult[];
}

interface iTunesSearchResult {
  trackName: string;
  trackTimeMillis?: number;
  artistName: string;
  collectionId: number;
  collectionName: string;
  artworkUrl100: string;
  artistViewUrl: string;
  collectionViewUrl: string;
  trackViewUrl: string;
}
//#endregion

export { findMatchingAlbum, findMatchingResult };

if (import.meta.main) {
  const client = await AppleMusicDiscordRPC.create();
  await client.run();
}
