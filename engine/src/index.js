import { getUser } from "./auth.js";
import { LinkStats } from "./stats.js";
export { LinkStats };

/*
 * KV layout
 *   <username>/<code>   -> long URL      a normal link
 *   <code>              -> long URL      a root link (admin, or users given a direct limit)
 *   account:<username>  -> owner's email, "moved:<new name>" or "deleted" (names are never reused)
 *   invite:<email>      -> username the admin set up, until that person first signs in
 *   block:<username>    -> "1" while the admin has blocked the user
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
const REPORT_REASONS = ["scam", "virus", "offensive", "other"];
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

const isInternal = (key) => /^(account|uid|plan|invite|block):/.test(key);
// Paths that WordPress and config scanners ask for all day. No link may use them.
const isScannerPath = (key) => /^(wp-|\.)|\.php$/i.test(key);
const statsFor = (env, workspace) => env.STATS.get(env.STATS.idFromName(workspace));
const reportsOf = (env) => statsFor(env, "@reports");
const isLive = (owner) => !!owner && owner !== "deleted" && !owner.startsWith("moved:");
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

/** Follows renames to the name in use today. */
async function currentName(name, env) {
  for (let i = 0; i < 5; i++) {
    const owner = await env.LINKS_KV.get(`account:${name}`);
    if (!owner?.startsWith("moved:")) break;
    name = owner.slice(6);
  }
  return name;
}

const isBlocked = async (env, username) => !!username && (await env.LINKS_KV.get(`block:${username}`)) !== null;
async function refuseBlocked(env, username) {
  if (await isBlocked(env, username)) fail(403, "Your account is blocked. Contact the site owner.");
}

/** The workspace this user owns, or null when they still have to claim one. */
async function workspaceOf(user, env) {
  const saved = await env.LINKS_KV.get(`uid:${user.uid}`);
  if (saved) {
    const current = await currentName(saved, env);
    if (current !== saved) await env.LINKS_KV.put(`uid:${user.uid}`, current);
    return current;
  }
  const invited = await env.LINKS_KV.get(`invite:${user.email}`);
  if (invited) {
    const current = await currentName(invited, env);
    await env.LINKS_KV.put(`uid:${user.uid}`, current);
    await env.LINKS_KV.delete(`invite:${user.email}`);
    return current;
  }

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

// ---------- Admin: users ----------

function cleanLimits(body) {
  const limits = { linkLimit: body.linkLimit, directLimit: body.directLimit };
  if (!Object.values(limits).every((n) => Number.isInteger(n) && n >= 0 && n <= 500))
    fail(400, "Limits must be whole numbers from 0 to 500.");
  return limits;
}
/** Names given by the admin need no number, unlike the ones people pick themselves. */
function cleanName(value) {
  const name = String(value ?? "").trim().toLowerCase();
  if (!validName(name) || name.startsWith("guest_")) fail(400, "Use 2 to 32 letters (a to z), numbers, dots or dashes in the name.");
  return name;
}
async function requireAccount(env, username) {
  const email = await env.LINKS_KV.get(`account:${username}`);
  if (!isLive(email)) fail(404, "That user has not registered a link name.");
  return email;
}

/** Sets up a name for someone by email. Also returns a name from before registration to its user. */
async function addUser(env, body) {
  const username = cleanName(body.username), limits = cleanLimits(body);
  const email = String(body.email ?? "").trim().toLowerCase();
  if (!/^[^\s@:]+@[^\s@:]+\.[^\s@:]+$/.test(email) || email.length > 254) fail(400, "Enter a valid email address.");
  if (await env.LINKS_KV.get(`account:${username}`)) fail(409, "That name is taken.");
  for (const { name } of await listKeys(env, "account:"))
    if ((await env.LINKS_KV.get(name))?.toLowerCase() === email)
      fail(409, `${email} already has the name "${name.slice(8)}". Edit that user instead.`);
  await env.LINKS_KV.put(`account:${username}`, email);
  await env.LINKS_KV.put(`invite:${email}`, username);
  await env.LINKS_KV.put(`plan:${username}`, JSON.stringify(limits));
  return { username, email, ...limits, blocked: false };
}

/** Gives a user a new name. Their old links keep working, see findLink. */
async function renameUser(env, body) {
  const from = String(body.username ?? ""), to = cleanName(body.newName);
  const email = await requireAccount(env, from);
  if (from === to) return { username: to };
  if (await isBlocked(env, from)) fail(409, "Unblock this user before changing the name.");
  const holder = await env.LINKS_KV.get(`account:${to}`);
  // The same email means an earlier rename stopped half way, so finish it.
  if (holder && holder !== email && holder !== `moved:${from}`) fail(409, "That name is taken.");
  const links = await listKeys(env, `${from}/`);
  if (!holder && (await env.LINKS_KV.list({ prefix: `${to}/`, limit: 1 })).keys.length) fail(409, "That name is taken.");
  if (links.length > 200) fail(409, "This user has too many links to rename.");

  // Copy everything first and remove the originals last, so a failure loses nothing.
  await env.LINKS_KV.put(`account:${to}`, email);
  const copy = async (key, target, metadata) => {
    const value = await env.LINKS_KV.get(key.name);
    if (value !== null) await env.LINKS_KV.put(target, value, { metadata, ...(key.expiration && { expiration: key.expiration }) });
  };
  for (const key of links) await copy(key, to + key.name.slice(from.length), key.metadata);
  const plan = await env.LINKS_KV.get(`plan:${from}`);
  if (plan) {
    for (const key of await rootKeysOf(env, from)) await copy(key, key.name, { ...key.metadata, owner: to });
    await env.LINKS_KV.put(`plan:${to}`, plan);
  }
  await statsFor(env, to).load(await statsFor(env, from).all());
  await env.LINKS_KV.put(`account:${from}`, `moved:${to}`);
  for (const key of links) await env.LINKS_KV.delete(key.name);
  if (plan) await env.LINKS_KV.delete(`plan:${from}`);
  await statsFor(env, from).clear();
  await reportsOf(env).moveReports(from, to);
  return { username: to };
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
  const blocked = new Set(all.filter((k) => k.name.startsWith("block:")).map((k) => k.name.slice(6)));
  const users = await Promise.all([...names].map(async (username) => {
    const [email, plan] = await Promise.all([env.LINKS_KV.get(`account:${username}`), planOf(username, env)]);
    return { username, email, linkLimit: plan.linkLimit, directLimit: plan.directLimit, blocked: blocked.has(username) };
  }));

  // Drop reports whose link has expired. The delay allows for a listing that lags.
  const keys = new Set(linkKeys.map((k) => k.name));
  const reports = [];
  for (const report of await reportsOf(env).reports()) {
    if (keys.has(report.link)) reports.push(report);
    else if (Date.now() - report.last > 3600_000) await reportsOf(env).dismiss(report.link);
  }
  return { links, reports, users: users.filter((u) => !u.email || isLive(u.email)) };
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
    await refuseBlocked(env, username);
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
    await refuseBlocked(env, access.username);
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
  await reportsOf(env).dismiss(keyFor(workspace, code)).catch(() => {});
}

// ---------- API ----------

async function api(request, env, ctx, path) {
  const route = `${request.method} ${path}`;

  if (route === "GET /api/me") {
    const user = await requireUser(request, env);
    const username = await workspaceOf(user, env);
    if (user.isAdmin) return { username, isAdmin: true, limit: null, directLimit: null, reports: await reportsOf(env).reportCount().catch(() => 0) };
    const plan = await planOf(username, env);
    return { username, isAdmin: false, limit: plan.linkLimit, directLimit: plan.directLimit, blocked: await isBlocked(env, username) };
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
      await requireAccount(env, username);
      const limits = cleanLimits(body);
      await env.LINKS_KV.put(`plan:${username}`, JSON.stringify(limits));
      return { username, ...limits };
    }

    case "/api/admin/add":
      await requireAdmin(request, env);
      return addUser(env, body);

    case "/api/admin/rename":
      await requireAdmin(request, env);
      return renameUser(env, body);

    case "/api/admin/block": {
      const admin = await requireAdmin(request, env);
      const username = String(body.username ?? "");
      if (!username || username.includes("/") || username.startsWith("@")) fail(400, "That is not a user.");
      if (username === (await workspaceOf(admin, env))) fail(400, "You cannot block yourself.");
      if (body.blocked === true) await env.LINKS_KV.put(`block:${username}`, "1");
      else await env.LINKS_KV.delete(`block:${username}`);
      return { username, blocked: body.blocked === true };
    }

    case "/api/admin/dismiss":
      await requireAdmin(request, env);
      await reportsOf(env).dismiss(String(body.link ?? ""));
      return { success: true };

    case "/api/report": {
      const text = String(body.link ?? "").trim().replace(/^(https?:\/\/)?/i, "https://");
      let url;
      try { url = new URL(text); } catch { fail(400, "Enter the short link, for example nano-url.org/abc."); }
      if (url.hostname !== new URL(request.url).hostname) fail(400, "Only links on nano-url.org can be reported here.");
      if (!REPORT_REASONS.includes(body.reason)) fail(400, "Choose what is wrong with the link.");
      const found = await findLink(url, env);
      if (!found) fail(404, "That link does not exist, or it has already been removed.");
      await reportsOf(env).report(found.key, body.reason, String(body.details ?? "").trim().slice(0, 500));
      return { success: true };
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
      // Otherwise a blocked user could delete the account and start again.
      await refuseBlocked(env, name);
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

function messagePage(env, status, title, text) {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f6fb;color:#111a3a;font:17px/1.5 system-ui,sans-serif}
main{padding:24px;max-width:26rem}h1{font-size:1.8rem;margin:0 0 .5rem}p{margin:0 0 1.5rem;color:#4b557a}a{color:#2f3fd0;font-weight:600}
@media(prefers-color-scheme:dark){body{background:#0b1026;color:#eef1ff}p{color:#a9b2d6}a{color:#8fa2ff}}</style>
<main><h1>${title}</h1><p>${text}</p><a href="${env.APP_URL}">Make a short link</a></main></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

/** Finds the link behind a short address: { key, longUrl, workspace, blocked }, or null. */
async function findLink(url, env) {
  const raw = url.pathname.slice(1).replace(/\/+$/, "");
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw).normalize("NFC");
  } catch {}
  const read = async (key) => {
    if (!key || isInternal(key) || new TextEncoder().encode(key).length > 512) return null;
    const slash = key.indexOf("/");
    const workspace = slash < 0 ? ROOT : key.slice(0, slash);
    const [{ value, metadata }, blocked] = await Promise.all([
      env.LINKS_KV.getWithMetadata(key),
      workspace !== ROOT && isBlocked(env, workspace),
    ]);
    if (!value) return null;
    return { key, longUrl: value, workspace, blocked: blocked || (await isBlocked(env, metadata?.owner)) };
  };
  // Exact match first, then lower case, because codes are saved in lower case.
  for (const key of new Set([decoded, raw, decoded.toLowerCase()])) {
    const found = await read(key);
    if (found) return found;
  }
  // The user may have been given a new name since this link was shared.
  const [name, ...rest] = decoded.toLowerCase().split("/");
  if (!rest.length || !validName(name)) return null;
  const current = await currentName(name, env);
  return current === name ? null : read(`${current}/${rest.join("/")}`);
}

async function redirect(url, env, ctx, isVisit) {
  const path = url.pathname.slice(1);
  if (/^\/*$/.test(path)) return Response.redirect(env.APP_URL, 302);
  if (path === "robots.txt") return new Response("User-agent: *\nDisallow: /api/\n");
  if (isScannerPath(path)) return new Response("Not found", { status: 404 });

  const found = await findLink(url, env);
  if (found?.blocked)
    return messagePage(env, 403, "This link has been turned off", "The site owner turned it off because of how it was used.");
  if (found && URL.canParse(found.longUrl)) {
    // Counted after the visitor is on their way, and never allowed to break a link.
    if (isVisit) ctx.waitUntil(statsFor(env, found.workspace).hit(found.key.slice(found.key.indexOf("/") + 1)).catch(() => {}));
    return Response.redirect(found.longUrl, 302);
  }
  return messagePage(env, 404, "This link does not exist",
    "It may have expired or been deleted. Check the spelling, or ask the person who sent it.");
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
