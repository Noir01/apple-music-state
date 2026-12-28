import { WorkerEntrypoint } from "cloudflare:workers";

const CACHE_KEY = "APPLE_MUSIC_RECENT_TRACK";
const DEFAULT_USER = "noir";
const DEFAULT_PLAYING_TTL_MS = 5 * 60 * 1000;
const MIN_PLAYING_TTL_MS = 60 * 1000;
const MAX_PLAYING_TTL_MS = 15 * 60 * 1000;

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

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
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

  const info = meta.additional_info && typeof meta.additional_info === "object"
    ? meta.additional_info
    : {};

  const durationMs =
    typeof info.duration_ms === "number" && Number.isFinite(info.duration_ms)
      ? info.duration_ms
      : typeof info.duration === "number" && Number.isFinite(info.duration)
        ? info.duration * 1000
        : null;

  const listenedAt =
    typeof item.listened_at === "number" && Number.isFinite(item.listened_at)
      ? item.listened_at * 1000
      : Date.now();

  const url =
    safeHttpsUrl(info.origin_url) ??
    safeHttpsUrl(info.apple_music_url) ??
    null;

  return { song, artist, album, url, durationMs, listenedAt };
}

async function readStoredTrack(env) {
  try {
    const raw = await env.SONG_CACHE.get(CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    console.error("Could not read track from KV", error);
    return null;
  }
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

    if (itemSong === targetSong) score += 4;
    else if (itemSong.includes(targetSong) || targetSong.includes(itemSong)) score += 2;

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

  const existing = await readStoredTrack(env);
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

  const playingUntil = isPlayingNow
    ? now + clamp(picked.durationMs ?? DEFAULT_PLAYING_TTL_MS, MIN_PLAYING_TTL_MS, MAX_PLAYING_TTL_MS)
    : sameTrack && typeof existing.playing_until === "number" && existing.playing_until > now
      ? existing.playing_until
      : 0;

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
    listened_at: picked.listenedAt,
    playing_until: playingUntil,
    updated_at: now,
  };

  await env.SONG_CACHE.put(CACHE_KEY, JSON.stringify(record));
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

async function handleListenBrainzApi(request, env, ctx, options = {}) {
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
    const stored = await readStoredTrack(env);

    if (endpoint === "playing-now") {
      const isPlaying = Boolean(
        stored?.song && stored.playing_until && Date.now() < stored.playing_until,
      );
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
      return await handleListenBrainzApi(request, this.env, this.ctx, {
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
      return handleListenBrainzApi(request, env, ctx, {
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
      const stored = await readStoredTrack(env);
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
            stored.url ??= found.url ?? null;
            stored.album_art ??= found.album_art ?? null;
            ctx.waitUntil(env.SONG_CACHE.put(CACHE_KEY, JSON.stringify(stored)));
          }
        } catch (error) {
          console.error("Could not enrich track metadata on GET", error);
        }
      }

      const playing = Boolean(
        stored.playing_until && Date.now() < stored.playing_until,
      );

      return jsonResponse(
        {
          song: stored.song ?? null,
          artist: stored.artist ?? null,
          album: stored.album ?? null,
          album_art: stored.album_art ?? null,
          url: stored.url ?? null,
          playing,
        },
        200,
        { ...CORS_HEADERS, "Cache-Control": "no-store" },
      );
    } catch (error) {
      console.error("Music Worker error", error);
      return new Response("Could not load listening history", {
        status: 500,
        headers: CORS_HEADERS,
      });
    }
  },
};
