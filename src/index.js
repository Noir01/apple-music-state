import { createDeveloperToken } from "./apple-music.mjs";

const CACHE_KEY = "APPLE_MUSIC_RECENT_TRACK";
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method !== "GET") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { ...CORS_HEADERS, Allow: "GET, OPTIONS" },
      });
    }

    try {
      const cached = await env.SONG_CACHE.get(CACHE_KEY);
      if (cached) {
        return new Response(cached, {
          headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
        });
      }

      if (!env.APPLE_MUSIC_USER_TOKEN) {
        throw new Error("APPLE_MUSIC_USER_TOKEN is missing");
      }

      const token = await createDeveloperToken(env);
      const response = await fetch(
        "https://api.music.apple.com/v1/me/recent/played/tracks?limit=1",
        {
          headers: {
            Authorization: "Bearer " + token,
            "Music-User-Token": env.APPLE_MUSIC_USER_TOKEN,
            Accept: "application/json",
          },
        },
      );

      if (!response.ok) {
        console.error("Apple Music API returned HTTP", response.status);
        return new Response("Could not fetch Apple Music listening history", {
          status: 502,
          headers: CORS_HEADERS,
        });
      }

      const { data } = await response.json();
      const track = data[0]?.attributes;
      const payload = JSON.stringify(track ? {
        song: track.name ?? null,
        artist: track.artistName ?? null,
        album: track.albumName ?? null,
        album_art: track.artwork?.url?.replaceAll("{w}", "600").replaceAll("{h}", "600") ?? null,
        url: track.url ?? null,
        playing: false,
      } : { playing: false });

      ctx.waitUntil(
        env.SONG_CACHE.put(CACHE_KEY, payload, { expirationTtl: 60 }).catch((error) => {
          console.error("Could not cache Apple Music track", error);
        }),
      );
      return new Response(payload, {
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    } catch (error) {
      console.error("Apple Music Worker error", error);
      return new Response("Could not load Apple Music listening history", {
        status: 500,
        headers: CORS_HEADERS,
      });
    }
  },
};
