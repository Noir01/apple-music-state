import { createServer } from "node:http";
import { createDeveloperToken } from "../src/apple-music.mjs";

const origin = "http://localhost:8788";

try {
  const token = await createDeveloperToken(process.env, origin);
  const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Authorize Apple Music</title>
<h1>Authorize Apple Music</h1>
<button type="button" disabled>Sign in to Apple Music</button>
<p role="status">Loading MusicKit…</p>
<label hidden>Music User Token
  <textarea readonly rows="5" cols="60" spellcheck="false"></textarea>
</label>
<script src="https://js-cdn.music.apple.com/musickit/v3/musickit.js" defer></script>
<script>
  const button = document.querySelector("button");
  const status = document.querySelector("[role=status]");
  const label = document.querySelector("label");
  const tokenField = document.querySelector("textarea");

  window.addEventListener("DOMContentLoaded", async () => {
    try {
      await MusicKit.configure({
        developerToken: ${JSON.stringify(token)},
        app: { name: "Apple Music Recently Played", build: "1.0.0" },
      });
      const music = MusicKit.getInstance();
      button.disabled = false;
      status.textContent = "";
      button.addEventListener("click", async () => {
        button.disabled = true;
        status.textContent = "Waiting for Apple Music authorization…";
        try {
          const userToken = await music.authorize();
          if (!userToken) throw new Error("Apple Music did not return a user token.");
          tokenField.value = userToken;
          label.hidden = false;
          status.textContent = "Copy this token into APPLE_MUSIC_USER_TOKEN.";
        } catch (error) {
          status.textContent = error.message || "Apple Music authorization failed.";
          button.disabled = false;
        }
      });
    } catch (error) {
      status.textContent = "Could not initialize MusicKit. Check your credentials and reload.";
    }
  });
</script>
</html>`;

  const server = createServer((request, response) => {
    if (request.headers.host !== "localhost:8788" || request.url !== "/" || request.method !== "GET") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    }).end(page);
  });
  server.listen(8788, "localhost", () => console.log("Open " + origin + " to authorize Apple Music."));
} catch (error) {
  console.error("Could not create the Apple Music developer token:", error.message);
  process.exitCode = 1;
}
