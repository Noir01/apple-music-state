# Apple Music Recently Played

A Cloudflare Worker that returns the most recently played track reported by your [Apple Music account](https://developer.apple.com/documentation/applemusicapi/get-v1-me-recent-played-tracks) as JSON.

The API returns `song`, `artist`, `album`, `album_art`, and `url`. Missing metadata is `null`. An empty history returns `{"playing":false}`. The legacy `playing` field is always `false` because the history API has no live playback state. To display the last played track in an existing widget, check `song` instead of `playing`.

The endpoint is public and supports cross-origin reads. It caches the track in Workers KV for 60 seconds. Apple Music may take additional time to update listening history.

## Local setup

1. Install Node.js 22 or newer and run `npm ci`.
2. With an Apple Developer Program membership, [create an Apple Music identifier and private key](https://developer.apple.com/help/account/configure-app-capabilities/create-a-media-identifier-and-private-key/). Keep the downloaded `.p8` file private.
3. Create a local `.dev.vars` file. Replace the placeholder values with your Team ID, key ID, and full multiline `.p8` contents.

   ```dotenv
   APPLE_MUSIC_TEAM_ID=YOUR_TEAM_ID
   APPLE_MUSIC_KEY_ID=YOUR_KEY_ID
   APPLE_MUSIC_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----
   YOUR_KEY_CONTENTS
   -----END PRIVATE KEY-----"
   ```

4. Run `npm run authorize` and open <http://localhost:8788> in your browser. Sign in with your Apple Music subscriber account, then copy the resulting token into `.dev.vars` as `APPLE_MUSIC_USER_TOKEN`. Stop the helper when finished.
5. Run `npm run dev` and request <http://localhost:8787> to check the result.

## Deploy to Cloudflare

Wrangler deploys a Worker named `apple-music-last-played` to your `workers.dev` subdomain and provisions a KV namespace for its cache. [Cloudflare resource provisioning](https://developers.cloudflare.com/changelog/post/2025-10-24-automatic-resource-provisioning/).

Upload the four values from `.dev.vars` as [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/) and deploy.

```sh
npx wrangler secret bulk .dev.vars
npm run deploy
```

For a new Worker, create the deployment with `npm run deploy` before uploading the secrets. The Worker signs short-lived developer tokens automatically. If Apple Music starts rejecting the user token, rerun the sign-in helper and update `APPLE_MUSIC_USER_TOKEN` locally and in Cloudflare.
