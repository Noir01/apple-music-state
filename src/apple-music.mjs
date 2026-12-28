function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function encodeClaim(value) {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

export async function createDeveloperToken(env, origin) {
  const { APPLE_MUSIC_TEAM_ID, APPLE_MUSIC_KEY_ID, APPLE_MUSIC_PRIVATE_KEY } = env;
  if (!APPLE_MUSIC_TEAM_ID || !APPLE_MUSIC_KEY_ID || !APPLE_MUSIC_PRIVATE_KEY) {
    throw new Error("Apple Music signing credentials are missing");
  }

  const pem = APPLE_MUSIC_PRIVATE_KEY
    .replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(pem), (char) => char.charCodeAt(0)),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );

  const issuedAt = Math.floor(Date.now() / 1000);
  const header = encodeClaim({ alg: "ES256", kid: APPLE_MUSIC_KEY_ID });
  const claims = encodeClaim({
    iss: APPLE_MUSIC_TEAM_ID,
    iat: issuedAt,
    exp: issuedAt + 3600,
    ...(origin ? { origin: [origin] } : {}),
  });
  const unsigned = header + "." + claims;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(unsigned),
  );
  return unsigned + "." + base64Url(new Uint8Array(signature));
}
