# music-state

A Cloudflare Worker that tracks and serves your currently playing or most recently played track as JSON at `https://music.srivastava.dev` (and `https://music.noir.ac`), backed by a strongly consistent SQLite Durable Object (`MusicState`).

Instead of paying for an Apple Developer MusicKit key or relying on Last.fm/ListenBrainz, this Worker exports a Cloudflare Zero Trust Gateway `GatewayMiddleware` entrypoint that intercepts `api.listenbrainz.org` scrobble traffic from any iOS/desktop ListenBrainz scrobbler (such as FastScrobbler) while connected to Cloudflare WARP with TLS decryption, stores the latest track in a SQLite Durable Object for instant zero-lag reads, and enriches the Apple Music link + artwork via Apple's free unauthenticated iTunes Search API.

## Public read endpoint

`GET /` returns:

```json
{
  "song": "Track Name",
  "artist": "Artist Name",
  "album": "Album Name",
  "album_art": "https://is1-ssl.mzstatic.com/.../600x600bb.jpg",
  "url": "https://music.apple.com/...",
  "playing": true
}
```

- `playing` is `true` while `last_updated` is less than 3 minutes old, and flips to `false` afterward while keeping the track stored as your last played song.
- If no track has been recorded yet, it returns `{"playing":false}`.

## Gateway Forward setup

1. Deploy this Worker to the same Cloudflare account as your Zero Trust Gateway.
2. Create a Gateway HTTP policy with action **Forward** matching `http.request.host == "api.listenbrainz.org"` pointing to this Worker's ID.
3. In your ListenBrainz-compatible scrobbler (e.g., FastScrobbler on iOS), enter any non-empty token (or the `SCROBBLE_TOKEN` Worker secret if configured).

## Direct HTTPS ingest (optional)

If you set the `SCROBBLE_TOKEN` Worker secret, the Worker also accepts authenticated ListenBrainz requests directly on `https://music.srivastava.dev/1/submit-listens` and `/1/validate-token` without requiring Gateway.
