import { getUser } from "./auth.js";
import { LinkStats } from "./stats.js";
export { LinkStats };

/*
 * KV layout
 *   <username>/<code>   -> long URL      a normal link
 *   <code>              -> long URL      a root link (admin, or users given a direct limit)
 *   account:<username>  -> owner's email, or "deleted" (names are never reused)
 *   uid:<firebase uid>  -> username
 *   plan:<username>     -> { linkLimit, directLimit } set by the admin; absent for most users
 * Link metadata: { longUrl, date, expires?, guest?, owner? }
 *   owner is the username behind a root link; root links without one are the admin's.
 */

const USER_LIMIT = 10;
const GUEST_LIMIT = 2;
const DAY = 86400;
const GUEST_TTL = 7 * DAY;
const ROOT = "@root"; // workspace name for root links in API calls and stats
const RESERVED_NAMES = ["admin", "root", "support", "help", "official", "moderator", "system", "guest", "temp"];
const RESERVED_ROOT_CODES = ["api", "robots.txt", "favicon.ico", "sitemap.xml"];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => { throw new ApiError(status, message); };
const reply = (data, status = 200) =>
  Response.json(data, { status, headers: { ...CORS, "Cache-Control": "no-store" } });

const isInternal = (key) => /^(account|uid|plan):/.test(key);
// Paths that WordPress and config scanners ask for all day. No link may use them.
const isScannerPath = (key) => /^(wp-|\.)|\.php$/i.test(key);
const statsFor = (env, workspace) => env.STATS.get(env.STATS.idFromName(workspace));
const keyFor = (workspace, code) => (workspace === ROOT ? code : `${workspace}/${code}`);

async function sha256(text) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Input checks ----------

function cleanCode(value) {
  const code = String(value ?? "").trim().normalize("NFC").toLowerCase().replace(/\s+/g, "_");
  // Letters of any script, so Gujarati codes work too.
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N}._-]{0,63}$/u.test(code) || isScannerPath(code))
    fail(400, "Use letters, numbers, dots, dashes or underscores in the short code (64 at most).");
  return code;
}

function cleanUrl(value, ownHost) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    fail(400, "Enter a full web address that starts with https://");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") fail(400, "Only http and https addresses are allowed.");
  if (url.hostname === ownHost) fail(400, "A short link cannot point to another short link.");
  if (url.href.length > 4096) fail(400, "That address is too long (4096 characters at most).");
  return url.href;
}

const validName = (name) => /^[a-z0-9][a-z0-9._-]{1,31}$/.test(name);

// ---------- Accounts ----------

/** The workspace this user owns, or null when they still have to claim one. */
async function workspaceOf(user, env) {
  const saved = await env.LINKS_KV.get(`uid:${user.uid}`);
  if (saved) return saved;

  // Accounts from before uid records existed. The name in the token is chosen by
  // the user, so it only counts if the stored owner email matches.
  const name = user.name;
  if (!validName(name)) return null;
  const owner = await env.LINKS_KV.get(`account:${name}`);
  if (owner?.toLowerCase() !== user.email) {
    if (owner || !user.isAdmin) return null;
    await env.LINKS_KV.put(`account:${name}`, user.email); // the admin's own unregistered name
  }
  await env.LINKS_KV.put(`uid:${user.uid}`, name);
  return name;
}

async function requireUser(request, env) {
  return (await getUser(request, env)) ?? fail(401, "Please sign in again.");
}

/** Resolves which workspace a signed-in request acts on. Never trusts the request for it. */
async function requireWorkspace(request, env, wantsRoot) {
  const user = await requireUser(request, env);
  const username = await workspaceOf(user, env);
  if (!username && !(wantsRoot && user.isAdmin))
    fail(403, "Choose your link name first. If you just did, wait a minute and try again.");
  return { user, username, workspace: wantsRoot ? ROOT : username };
}

/** The user's limits. `custom` is true once the admin has ever set them. */
async function planOf(username, env) {
  const saved = username && (await env.LINKS_KV.get(`plan:${username}`, "json"));
  return { linkLimit: USER_LIMIT, directLimit: 0, ...saved, custom: !!saved };
}

async function requireAdmin(request, env) {
  const user = await requireUser(request, env);
  if (!user.isAdmin) fail(403, "Only the site owner can do this.");
  return user;
}

async function nameStatus(name, user, env) {
  if (!validName(name)) return "Use 2 to 32 letters, numbers, dots or dashes.";
  const owner = await env.LINKS_KV.get(`account:${name}`);
  if (owner && owner.toLowerCase() === user.email) return null;
  if (owner) return "That name is taken.";
  if (user.isAdmin) return null;
  if (RESERVED_NAMES.some((word) => name.includes(word))) return "That name is reserved.";
  if (!/\d/.test(name)) return "Add a number to the name.";
  // Links made before names were registered: do not let a stranger adopt them.
  const existing = await env.LINKS_KV.list({ prefix: `${name}/`, limit: 1 });
  return existing.keys.length ? "That name is taken." : null;
}

// ---------- Links ----------

async function listKeys(env, prefix) {
  const keys = [];
  let cursor;
  do {
    const page = await env.LINKS_KV.list({ prefix, cursor });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

const isRootLink = (key) => !key.includes("/") && !isInternal(key);

/** Root links belonging to one user, or the admin's own when username is null. */
const rootKeysOf = async (env, username) =>
  (await listKeys(env)).filter((k) => isRootLink(k.name) && (k.metadata?.owner ?? null) === username);

async function describeLink(env, { name, metadata }, stats) {
  const slash = name.indexOf("/");
  const code = name.slice(slash + 1);
  return {
    code,
    direct: slash < 0,
    // Very long URLs do not fit in metadata, and links typed into the dashboard have none.
    longUrl: metadata?.longUrl ?? (await env.LINKS_KV.get(name)) ?? "",
    date: metadata?.date ?? null,
    expires: metadata?.expires ?? null,
    clicks: stats ? stats[code]?.clicks ?? 0 : null,
    lastClick: stats?.[code]?.last ?? null,
  };
}

async function listLinks(env, workspace, keys) {
  const stats = await statsFor(env, workspace).all().catch(() => ({}));
  return Promise.all(keys.map((key) => describeLink(env, key, stats)));
}

/** Everything the admin page shows, from a single pass over the store. */
async function adminOverview(env) {
  const all = await listKeys(env);
  const linkKeys = all.filter((k) => !isInternal(k.name));
  const spaceOf = (name) => (name.includes("/") ? name.slice(0, name.indexOf("/")) : ROOT);

  // Guest links are short lived, so their clicks are not worth one lookup per guest.
  const spaces = [...new Set(linkKeys.map((k) => spaceOf(k.name)))].filter((s) => !s.startsWith("guest_"));
  const stats = new Map(await Promise.all(spaces.map(async (s) => [s, await statsFor(env, s).all().catch(() => ({}))])));
  const links = await Promise.all(linkKeys.map(async (key) => ({
    ...(await describeLink(env, key, stats.get(spaceOf(key.name)))),
    workspace: spaceOf(key.name),
    owner: key.metadata?.owner ?? null,
  })));

  const names = new Set(all.filter((k) => k.name.startsWith("account:")).map((k) => k.name.slice(8)));
  // Links from before names were registered: show the name even though nobody owns it.
  for (const space of spaces) if (space !== ROOT) names.add(space);
  const users = await Promise.all([...names].map(async (username) => {
    const [email, plan] = await Promise.all([env.LINKS_KV.get(`account:${username}`), planOf(username, env)]);
    return { username, email, linkLimit: plan.linkLimit, directLimit: plan.directLimit };
  }));
  return { links, users: users.filter((u) => u.email !== "deleted") };
}

async function saveLink(request, env, ctx, body) {
  const code = cleanCode(body.code);
  const longUrl = cleanUrl(body.longUrl, new URL(request.url).hostname);
  const signedIn = request.headers.has("Authorization");
  let workspace, username = null, isAdmin = false, guestHash;

  if (signedIn) {
    const access = await requireWorkspace(request, env, body.direct === true);
    ({ workspace, username } = access);
    isAdmin = access.user.isAdmin;
  } else {
    if (body.direct) fail(401, "Please sign in again.");
    workspace = String(body.guestId ?? "");
    if (!/^guest_[a-z0-9]{4,12}$/.test(workspace) || !/^[a-f0-9]{32}$/.test(body.guestKey ?? ""))
      fail(400, "Guest details are missing. Reload the page and try again.");
    guestHash = await sha256(body.guestKey);
  }
  const isRoot = workspace === ROOT;
  if (isRoot && (RESERVED_ROOT_CODES.includes(code) || (!isAdmin && RESERVED_NAMES.includes(code))))
    fail(400, "That short code is reserved.");

  const key = keyFor(workspace, code);
  const { value: current, metadata: old } = await env.LINKS_KV.getWithMetadata(key);
  if (current !== null && !body.update) fail(409, `"${code}" is already in use. Edit that link or pick another code.`);
  if (current === null && body.update) fail(404, "That link no longer exists.");
  if (current !== null && !signedIn) fail(403, "Guest links cannot be edited.");
  if (current !== null && isRoot && !isAdmin && old?.owner !== username) fail(403, "That direct link is not yours.");

  if (current === null && !isAdmin) {
    const plan = signedIn && (await planOf(username, env));
    if (isRoot) {
      if (!plan.directLimit) fail(403, "Your account cannot make direct links.");
      // Another user's name must not become somebody else's link.
      const holder = code !== username && (await env.LINKS_KV.get(`account:${code}`));
      if (holder) fail(409, "That short code is someone's link name. Pick another code.");
      if ((await rootKeysOf(env, username)).length >= plan.directLimit)
        fail(403, `You have reached your limit of ${plan.directLimit} direct links.`);
    } else {
      const limit = signedIn ? plan.linkLimit : GUEST_LIMIT;
      const { keys } = await env.LINKS_KV.list({ prefix: `${workspace}/`, limit: Math.max(limit, 1) });
      if (keys.length >= limit)
        fail(403, signedIn ? `You have reached your limit of ${limit} links.` : `Guests can keep ${limit} links. Sign in to make more.`);
    }
  }

  const now = Math.floor(Date.now() / 1000);
  let expires = old?.expires ?? null;
  if (!signedIn) expires = now + GUEST_TTL;
  else if (body.expiresInDays !== undefined) {
    const days = Number(body.expiresInDays);
    if (!Number.isInteger(days) || days < 0 || days > 3650) fail(400, "That expiry is not valid.");
    expires = days ? now + days * DAY : null;
  }
  if (expires !== null && expires < now + 60) fail(409, "This link is about to expire. Choose a new expiry.");

  const metadata = { longUrl, date: old?.date ?? new Date().toISOString() };
  if (expires) metadata.expires = expires;
  if (guestHash) metadata.guest = guestHash;
  const owner = current === null ? (isRoot && !isAdmin ? username : null) : old?.owner;
  if (owner) metadata.owner = owner;
  // KV allows 1024 bytes of metadata; the full URL is always in the value.
  if (new TextEncoder().encode(JSON.stringify(metadata)).length > 1000) delete metadata.longUrl;

  await env.LINKS_KV.put(key, longUrl, { metadata, ...(expires && { expiration: expires }) });

  if (current === null) {
    // A reused code must not inherit the clicks of an expired link.
    ctx.waitUntil(statsFor(env, workspace).remove(code).catch(() => {}));
  }
  if (env.SHEET_WEBHOOK_URL) {
    ctx.waitUntil(fetch(env.SHEET_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: isRoot ? owner || "" : workspace, shortcode: code, longUrl }),
    }).catch(() => {}));
  }
  return { code, longUrl, direct: isRoot, date: metadata.date, expires };
}

async function deleteLink(request, env, body) {
  const code = String(body.code ?? "");
  if (!code) fail(400, "Missing short code.");
  let workspace;
  if (request.headers.has("Authorization")) {
    const access = await requireWorkspace(request, env, body.direct === true);
    workspace = access.workspace;
    if (workspace === ROOT) {
      if (!isRootLink(code)) fail(400, "That is not a direct link.");
      if (!access.user.isAdmin) {
        const { value, metadata } = await env.LINKS_KV.getWithMetadata(code);
        if (value === null) return;
        if (metadata?.owner !== access.username) fail(403, "That direct link is not yours.");
      }
    }
  } else {
    workspace = String(body.guestId ?? "");
    if (!workspace.startsWith("guest_") || workspace.includes("/")) fail(401, "Please sign in again.");
    const { value, metadata } = await env.LINKS_KV.getWithMetadata(keyFor(workspace, code));
    if (value === null) return;
    if (!metadata?.guest || metadata.guest !== (await sha256(String(body.guestKey ?? ""))))
      fail(403, "This guest link can only be deleted from the browser that made it.");
  }
  await removeLink(env, workspace, code);
}

async function removeLink(env, workspace, code) {
  await env.LINKS_KV.delete(keyFor(workspace, code));
  await statsFor(env, workspace).remove(code).catch(() => {});
}

// ---------- API ----------

async function api(request, env, ctx, path) {
  const route = `${request.method} ${path}`;

  if (route === "GET /api/me") {
    const user = await requireUser(request, env);
    const username = await workspaceOf(user, env);
    if (user.isAdmin) return { username, isAdmin: true, limit: null, directLimit: null };
    const plan = await planOf(username, env);
    return { username, isAdmin: false, limit: plan.linkLimit, directLimit: plan.directLimit };
  }
  if (route === "GET /api/links") {
    const { user, workspace } = await requireWorkspace(request, env, false);
    // Finding root links means reading every key, so only do it for people who can have some.
    const hasRoot = user.isAdmin || (await planOf(workspace, env)).custom;
    const lists = await Promise.all([
      listLinks(env, workspace, await listKeys(env, `${workspace}/`)),
      hasRoot ? listLinks(env, ROOT, await rootKeysOf(env, user.isAdmin ? null : workspace)) : [],
    ]);
    return { links: lists.flat() };
  }
  if (route === "GET /api/admin") {
    await requireAdmin(request, env);
    return adminOverview(env);
  }
  if (request.method !== "POST") fail(404, "Not found.");

  if (env.WRITE_LIMITER) {
    const { success } = await env.WRITE_LIMITER.limit({ key: request.headers.get("CF-Connecting-IP") || "unknown" });
    if (!success) fail(429, "Too many requests. Wait a minute and try again.");
  }
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") fail(400, "The request was not valid.");

  switch (path) {
    case "/api/links/save":
      return { link: await saveLink(request, env, ctx, body) };

    case "/api/links/delete":
      await deleteLink(request, env, body);
      return { success: true };

    case "/api/admin/limits": {
      await requireAdmin(request, env);
      const username = String(body.username ?? "");
      const owner = await env.LINKS_KV.get(`account:${username}`);
      if (!owner || owner === "deleted") fail(404, "That user has not registered a link name.");
      const limits = { linkLimit: body.linkLimit, directLimit: body.directLimit };
      if (!Object.values(limits).every((n) => Number.isInteger(n) && n >= 0 && n <= 500))
        fail(400, "Limits must be whole numbers from 0 to 500.");
      await env.LINKS_KV.put(`plan:${username}`, JSON.stringify(limits));
      return { username, ...limits };
    }

    case "/api/admin/delete": {
      await requireAdmin(request, env);
      const workspace = String(body.workspace ?? ""), code = String(body.code ?? "");
      if (!workspace || !code || workspace.includes("/") || isInternal(keyFor(workspace, code)) || (workspace === ROOT && !isRootLink(code)))
        fail(400, "That is not a link.");
      await removeLink(env, workspace, code);
      return { success: true };
    }

    case "/api/claim": {
      const user = await requireUser(request, env);
      const already = await workspaceOf(user, env);
      if (already) return { username: already };
      const name = String(body.username ?? "").trim().toLowerCase();
      const problem = await nameStatus(name, user, env);
      if (problem) fail(409, problem);
      await env.LINKS_KV.put(`account:${name}`, user.email);
      await env.LINKS_KV.put(`uid:${user.uid}`, name);
      return { username: name };
    }

    case "/api/account/delete": {
      const user = await requireUser(request, env);
      const name = await workspaceOf(user, env);
      if (name) {
        if ((await planOf(name, env)).custom) {
          for (const key of await rootKeysOf(env, name)) await removeLink(env, ROOT, key.name);
          await env.LINKS_KV.delete(`plan:${name}`);
        }
        for (const key of await listKeys(env, `${name}/`)) await env.LINKS_KV.delete(key.name);
        await statsFor(env, name).clear().catch(() => {});
        await env.LINKS_KV.put(`account:${name}`, "deleted");
        await env.LINKS_KV.delete(`uid:${user.uid}`);
      }
      return { success: true };
    }
  }
  fail(404, "Not found.");
}

// ---------- Redirects ----------

function notFound(env) {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Link not found</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f6fb;color:#111a3a;font:17px/1.5 system-ui,sans-serif}
main{padding:24px;max-width:26rem}h1{font-size:1.8rem;margin:0 0 .5rem}p{margin:0 0 1.5rem;color:#4b557a}a{color:#2f3fd0;font-weight:600}
@media(prefers-color-scheme:dark){body{background:#0b1026;color:#eef1ff}p{color:#a9b2d6}a{color:#8fa2ff}}</style>
<main><h1>This link does not exist</h1><p>It may have expired or been deleted. Check the spelling, or ask the person who sent it.</p><a href="${env.APP_URL}">Make a short link</a></main></html>`,
    { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

async function redirect(url, env, ctx, isVisit) {
  const raw = url.pathname.slice(1).replace(/\/+$/, "");
  if (raw === "") return Response.redirect(env.APP_URL, 302);
  if (raw === "robots.txt") return new Response("User-agent: *\nDisallow: /api/\n");
  if (isScannerPath(raw)) return new Response("Not found", { status: 404 });

  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw).normalize("NFC");
  } catch {}
  // Exact match first, then lower case, because codes are saved in lower case.
  for (const key of new Set([decoded, raw, decoded.toLowerCase()])) {
    if (isInternal(key) || new TextEncoder().encode(key).length > 512) continue;
    const longUrl = await env.LINKS_KV.get(key);
    if (!longUrl) continue;
    const slash = key.indexOf("/");
    const workspace = slash < 0 ? ROOT : key.slice(0, slash);
    // Counted after the visitor is on their way, and never allowed to break a link.
    if (isVisit) ctx.waitUntil(statsFor(env, workspace).hit(key.slice(slash + 1)).catch(() => {}));
    try {
      return Response.redirect(longUrl, 302);
    } catch {
      break; // the stored value is not a URL
    }
  }
  return notFound(env);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
      try {
        return reply(await api(request, env, ctx, url.pathname));
      } catch (error) {
        if (error instanceof ApiError) return reply({ error: error.message }, error.status);
        console.error(error);
        return reply({ error: "Something went wrong. Please try again." }, 500);
      }
    }
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    return redirect(url, env, ctx, request.method === "GET");
  },
};
