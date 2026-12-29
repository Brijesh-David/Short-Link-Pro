// Verifies Firebase ID tokens, so the server knows who is calling.
const JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
let cache = { keys: [], expires: 0 };

const bytes = (b64url) =>
  Uint8Array.from(atob(b64url.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const json = (b64url) => JSON.parse(new TextDecoder().decode(bytes(b64url)));

async function signingKey(kid) {
  if (Date.now() > cache.expires || !cache.keys.some((k) => k.kid === kid)) {
    const res = await fetch(JWKS_URL);
    if (!res.ok) throw new Error("Could not load Google signing keys");
    const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("Cache-Control") || "")?.[1] || 300);
    cache = { keys: (await res.json()).keys, expires: Date.now() + maxAge * 1000 };
  }
  return cache.keys.find((k) => k.kid === kid);
}

/** Returns { uid, email, name, isAdmin }, or null when the token is not valid. */
export async function getUser(request, env) {
  const token = /^Bearer (.+)$/.exec(request.headers.get("Authorization") || "")?.[1];
  if (!token) return null;
  const [head, body, signature] = token.split(".");
  let header, claims, sig;
  try {
    header = json(head);
    claims = json(body);
    sig = bytes(signature);
  } catch {
    return null;
  }
  const project = env.FIREBASE_PROJECT_ID;
  const now = Date.now() / 1000;
  if (
    header.alg !== "RS256" ||
    claims.aud !== project ||
    claims.iss !== `https://securetoken.google.com/${project}` ||
    !(claims.exp > now) ||
    !(claims.iat <= now + 60) ||
    !claims.sub ||
    !claims.email ||
    claims.email_verified !== true
  ) return null;

  const jwk = await signingKey(header.kid);
  if (!jwk) return null;
  const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("jwk", jwk, alg, false, ["verify"]);
  if (!(await crypto.subtle.verify(alg, key, sig, new TextEncoder().encode(`${head}.${body}`)))) return null;

  const email = claims.email.toLowerCase();
  const admin = (env.ADMIN_EMAIL || "").trim().toLowerCase();
  return { uid: claims.sub, email, name: claims.name || "", isAdmin: admin !== "" && email === admin };
}
