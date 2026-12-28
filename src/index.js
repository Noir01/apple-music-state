import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

const DEFAULT_USER = "noir";
const PLAYING_WINDOW_MS = 3 * 60 * 1000;
const LIVE_SINGLE_THRESHOLD_MS = 10 * 60 * 1000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

function normalize(value) {
  return (value ?? "")
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function extractToken(request) {
  const auth = request.headers.get("Authorization") ?? "";
  const match = auth.match(/^(?:Token|Bearer)\s+(.+)$/i);
  if (match) return match[1].trim();
  const url = new URL(request.url);
  return url.searchParams.get("token")?.trim() || "";
}

function isTokenValid(token, env, { requireConfiguredSecret = false } = {}) {
  if (!token) return false;
  if (env.SCROBBLE_TOKEN) {
    return token === env.SCROBBLE_TOKEN;
  }
  return !requireConfiguredSecret;
}

function safeHttpsUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function parseListenItem(item) {
  const meta = item?.track_metadata;
  if (!meta || typeof meta !== "object") return null;

  const song = typeof meta.track_name === "string" ? meta.track_name.trim() : "";
  if (!song) return null;

  const artist =
    typeof meta.artist_name === "string" && meta.artist_name.trim()
      ? meta.artist_name.trim()
      : null;
  const album =
    typeof meta.release_name === "string" && meta.release_name.trim()
      ? meta.release_name.trim()
      : null;

  const info =
    meta.additional_info && typeof meta.additional_info === "object"
      ? meta.additional_info
      : {};

  const listenedAt =
    typeof item.listened_at === "number" && Number.isFinite(item.listened_at)
      ? item.listened_at * 1000
      : Date.now();

  const url =
    safeHttpsUrl(info.origin_url) ??
    safeHttpsUrl(info.apple_music_url) ??
    null;

  return { song, artist, album, url, listenedAt };
}

function isCurrentlyPlaying(record, now = Date.now()) {
  return Boolean(
    record?.song &&
      typeof record.last_updated === "number" &&
      now - record.last_updated < PLAYING_WINDOW_MS,
  );
}

async function lookupAppleMusicMetadata(song, artist) {
  const query = [artist, song].filter(Boolean).join(" ");
  if (!query) return null;

  const endpoint =
    "https://itunes.apple.com/search?entity=song&limit=5&term=" +
    encodeURIComponent(query);

  const response = await fetch(endpoint, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) return null;

  const data = await response.json();
  const results = Array.isArray(data?.results) ? data.results : [];
  if (results.length === 0) return null;

  const targetSong = normalize(song);
  const targetArtist = normalize(artist);

  let best = null;
  let bestScore = -1;

  for (const item of results) {
    const itemSong = normalize(item.trackName);
    const itemArtist = normalize(item.artistName);
    let score = 0;

    if (targetSong) {
      if (itemSong === targetSong) score += 4;
      else if (itemSong.includes(targetSong) || targetSong.includes(itemSong)) score += 2;
    }

    if (targetArtist) {
      if (itemArtist === targetArtist) score += 4;
      else if (itemArtist.includes(targetArtist) || targetArtist.includes(itemArtist)) score += 2;
    }

    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }

  if (!best || bestScore < 2) return null;

  const url = safeHttpsUrl(best.trackViewUrl);
  const albumArt =
    typeof best.artworkUrl100 === "string"
      ? safeHttpsUrl(best.artworkUrl100.replace(/\/\d+x\d+bb\./, "/600x600bb."))
      : null;

  return { url, album_art: albumArt };
}

function getStateStub(env) {
  const id = env.MUSIC_STATE.idFromName("global");
  return env.MUSIC_STATE.get(id);
}

export class MusicState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.cached = undefined;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS track_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        payload TEXT NOT NULL
      )
    `);
  }

  getTrack() {
    if (this.cached !== undefined) {
      return this.cached;
    }
    const row = this.sql
      .exec("SELECT payload FROM track_state WHERE id = 1")
      .toArray()[0];
    this.cached = row ? JSON.parse(row.payload) : null;
    return this.cached;
  }

  setTrack(record) {
    this.sql.exec(
      "INSERT OR REPLACE INTO track_state (id, payload) VALUES (1, ?)",
      JSON.stringify(record),
    );
    this.cached = record;
    return record;
  }

  enrichIfMatching(song, artist, lastUpdated, url, albumArt) {
    const current = this.getTrack();
    if (
      !current ||
      current.song !== song ||
      current.artist !== artist ||
      current.last_updated !== lastUpdated
    ) {
      return current;
    }
    const updated = {
      ...current,
      url: current.url ?? url ?? null,
      album_art: current.album_art ?? albumArt ?? null,
    };
    return this.setTrack(updated);
  }
}

async function handleSubmitListens(body, env) {
  const listenType = body?.listen_type;
  const items = Array.isArray(body?.payload) ? body.payload : [];
  const parsed = items.map(parseListenItem).filter(Boolean);
  if (parsed.length === 0) return;

  const now = Date.now();
  const isPlayingNow = listenType === "playing_now";

  const picked = isPlayingNow
    ? parsed[0]
    : parsed.reduce((latest, item) =>
        item.listenedAt > latest.listenedAt ? item : latest,
      );

  const stub = getStateStub(env);
  const existing = await stub.getTrack();

  if (
    !isPlayingNow &&
    existing &&
    typeof existing.listened_at === "number" &&
    existing.listened_at > picked.listenedAt
  ) {
    return;
  }

  const sameTrack =
    existing &&
    existing.song === picked.song &&
    existing.artist === picked.artist;

  let lastUpdated;
  if (isPlayingNow) {
    lastUpdated = now;
  } else if (listenType === "single" && now - picked.listenedAt < LIVE_SINGLE_THRESHOLD_MS) {
    lastUpdated = now;
  } else {
    lastUpdated = picked.listenedAt;
  }

  let url = picked.url ?? (sameTrack ? existing.url ?? null : null);
  let albumArt = sameTrack ? existing.album_art ?? null : null;

  if (!url || !albumArt) {
    try {
      const found = await lookupAppleMusicMetadata(picked.song, picked.artist);
      if (found) {
        url ??= found.url ?? null;
        albumArt ??= found.album_art ?? null;
      }
    } catch (error) {
      console.error("Could not enrich track metadata via iTunes Search", error);
    }
  }

  const record = {
    song: picked.song,
    artist: picked.artist,
    album: picked.album,
    album_art: albumArt,
    url,
    listened_at: isPlayingNow ? now : picked.listenedAt,
    last_updated: lastUpdated,
  };

  await stub.setTrack(record);
}

function toListenBrainzListen(record, includeTimestamp = true) {
  return {
    ...(includeTimestamp
      ? { listened_at: Math.floor((record.listened_at ?? Date.now()) / 1000) }
      : {}),
    track_metadata: {
      artist_name: record.artist ?? "",
      track_name: record.song ?? "",
      ...(record.album ? { release_name: record.album } : {}),
    },
  };
}

async function handleListenBrainzApi(request, env, options = {}) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (path === "/1/validate-token" && request.method === "GET") {
    const token = extractToken(request);
    const valid = isTokenValid(token, env, options);
    return jsonResponse(
      valid
        ? {
            code: 200,
            message: "Token valid.",
            valid: true,
            user_name: DEFAULT_USER,
          }
        : {
            code: 200,
            message: "Token invalid.",
            valid: false,
          },
    );
  }

  if (path === "/1/submit-listens" && request.method === "POST") {
    const token = extractToken(request);
    if (!isTokenValid(token, env, options)) {
      return jsonResponse(
        { code: 401, error: "You need to provide a valid Authorization header." },
        401,
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ code: 400, error: "Invalid JSON payload." }, 400);
    }

    await handleSubmitListens(body, env);
    return jsonResponse({ status: "ok" });
  }

  const userMatch = path.match(/^\/1\/user\/([^/]+)\/(playing-now|listens|listen-count)$/);
  if (userMatch && request.method === "GET") {
    const [, userName, endpoint] = userMatch;
    const stored = await getStateStub(env).getTrack();

    if (endpoint === "playing-now") {
      const isPlaying = isCurrentlyPlaying(stored);
      return jsonResponse({
        payload: {
          count: isPlaying ? 1 : 0,
          listens: isPlaying ? [toListenBrainzListen(stored, false)] : [],
          playing_now: isPlaying,
          user_id: userName,
        },
      });
    }

    if (endpoint === "listens") {
      const hasTrack = Boolean(stored?.song);
      return jsonResponse({
        payload: {
          count: hasTrack ? 1 : 0,
          latest_listen_ts: hasTrack
            ? Math.floor((stored.listened_at ?? Date.now()) / 1000)
            : 0,
          listens: hasTrack ? [toListenBrainzListen(stored, true)] : [],
          user_id: userName,
        },
      });
    }

    if (endpoint === "listen-count") {
      return jsonResponse({
        payload: { count: stored?.song ? 1 : 0 },
      });
    }
  }

  return jsonResponse({ status: "ok" });
}

export class GatewayMiddleware extends WorkerEntrypoint {
  async handle(request, _context, _next) {
    try {
      return await handleListenBrainzApi(request, this.env, {
        requireConfiguredSecret: false,
      });
    } catch (error) {
      console.error("GatewayMiddleware ListenBrainz intercept error", error);
      return jsonResponse({ code: 500, error: "Internal server error." }, 500);
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    if (url.pathname.startsWith("/1/")) {
      return handleListenBrainzApi(request, env, {
        requireConfiguredSecret: true,
      });
    }

    if (request.method !== "GET") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { ...CORS_HEADERS, Allow: "GET, OPTIONS" },
      });
    }

    try {
      const stub = getStateStub(env);
      let stored = await stub.getTrack();
      if (!stored?.song) {
        return jsonResponse(
          { playing: false },
          200,
          { ...CORS_HEADERS, "Cache-Control": "no-store" },
        );
      }

      if (!stored.url || !stored.album_art) {
        try {
          const found = await lookupAppleMusicMetadata(stored.song, stored.artist);
          if (found && (found.url || found.album_art)) {
            stored = {
              ...stored,
              url: stored.url ?? found.url ?? null,
              album_art: stored.album_art ?? found.album_art ?? null,
            };
            ctx.waitUntil(
              stub.enrichIfMatching(
                stored.song,
                stored.artist,
                stored.last_updated,
                found.url ?? null,
                found.album_art ?? null,
              ),
            );
          }
        } catch (error) {
          console.error("Could not enrich track metadata on GET", error);
        }
      }

      return jsonResponse(
        {
          song: stored.song ?? null,
          artist: stored.artist ?? null,
          album: stored.album ?? null,
          album_art: stored.album_art ?? null,
          url: stored.url ?? null,
          playing: isCurrentlyPlaying(stored),
        },
        200,
        { ...CORS_HEADERS, "Cache-Control": "no-store" },
      );
    } catch (error) {
      console.error("Music State Worker error", error);
      return new Response("Could not load listening state", {
        status: 500,
        headers: CORS_HEADERS,
      });
    }
  },
};
