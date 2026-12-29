import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Miniflare, Response as MfResponse } from "miniflare";

const PROJECT = "test-project";
const ALG = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const BASE = "https://nano.test";
const GUEST = { guestId: "guest_ab12", guestKey: "a".repeat(32) };
let mf, kv, goodKey, badKey;

const b64 = (x) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
async function token(email, claims = {}, key = goodKey, header = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "RS256", kid: "k1", ...header });
  const body = b64({
    aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`, sub: `uid-${email}`,
    iat: now - 5, exp: now + 3600, email, email_verified: true, ...claims,
  });
  const sig = await crypto.subtle.sign(ALG, key.privateKey, Buffer.from(`${head}.${body}`));
  return `${head}.${body}.${Buffer.from(sig).toString("base64url")}`;
}
async function call(path, { as, claims, body, raw } = {}) {
  const headers = {};
  const auth = raw ?? (as && (await token(as, claims)));
  if (auth) headers.Authorization = `Bearer ${auth}`;
  const res = await mf.dispatchFetch(BASE + path, {
    method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json()) };
}
const go = (path, init) => mf.dispatchFetch(BASE + path, { redirect: "manual", ...init });
const save = (as, body, claims) => call("/api/links/save", { as, claims, body });

before(async () => {
  const gen = () => crypto.subtle.generateKey({ ...ALG, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"]);
  [goodKey, badKey] = [await gen(), await gen()];
  const jwk = { ...(await crypto.subtle.exportKey("jwk", goodKey.publicKey)), kid: "k1" };
  mf = new Miniflare({
    modules: true, modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
    rootPath: new URL("../src", import.meta.url).pathname, scriptPath: "index.js",
    compatibilityDate: "2026-08-01", kvNamespaces: ["LINKS_KV"],
    durableObjects: { STATS: { className: "LinkStats", useSQLite: true } },
    bindings: { APP_URL: "https://app.test/", FIREBASE_PROJECT_ID: PROJECT, ADMIN_EMAIL: "Owner@x.com" },
    outboundService: () => MfResponse.json({ keys: [jwk] }, { headers: { "Cache-Control": "max-age=3600" } }),
  });
  kv = await mf.getKVNamespace("LINKS_KV");
});
after(() => mf.dispose());
beforeEach(async () => {
  for (const { name } of (await kv.list()).keys) await kv.delete(name);
  await kv.put("account:asha1", "asha@x.com");
  await kv.put("account:ravi2", "ravi@x.com");
  await kv.put("asha1/notes", "https://e.com/notes", { metadata: { longUrl: "https://e.com/notes", date: "2026-01-01" } });
});
const asha = { name: "asha1" }, ravi = { name: "ravi2" };

test("existing links and dashboard-made root links keep redirecting", async () => {
  await kv.put("w3t", "https://tools.test/");
  for (const [path, to] of [["/asha1/notes", "https://e.com/notes"], ["/w3t", "https://tools.test/"], ["/W3T/", "https://tools.test/"], ["/", "https://app.test/"]]) {
    const res = await go(path);
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get("location"), to);
  }
  assert.equal((await go("/nope")).status, 404);
});
test("account records and scanner paths are never served", async () => {
  await go("/api/me");
  for (const p of ["/account:asha1", "/account%3Aasha1", "/ACCOUNT:asha1", "/uid:1", "/wp-admin/install.php", "/.env"])
    assert.equal((await go(p)).status, 404, p);
});
test("the old unauthenticated endpoints are gone", async () => {
  assert.equal((await call("/api/list?username=asha1")).status, 404);
  assert.equal((await call("/api/delete", { body: { username: "asha1", shortcode: "notes" } })).status, 404);
  assert.equal((await call("/api/create", { body: { username: "asha1", shortcode: "notes", longUrl: "https://evil.test" } })).status, 404);
  assert.equal(await kv.get("asha1/notes"), "https://e.com/notes");
});
test("forged, expired, foreign and unverified tokens are rejected", async () => {
  const past = Math.floor(Date.now() / 1000) - 10;
  const none = (await token("owner@x.com", {}, goodKey, { alg: "none" }));
  for (const raw of [
    "junk", "a.b.c", none, await token("owner@x.com", {}, badKey), await token("owner@x.com", { exp: past }),
    await token("owner@x.com", { aud: "other" }), await token("owner@x.com", { iss: "https://evil" }),
    await token("owner@x.com", { email_verified: false }), await token("owner@x.com", {}, goodKey, { kid: "zz" }),
  ]) assert.equal((await call("/api/me", { raw })).status, 401);
});
test("a user cannot reach another workspace by renaming themselves", async () => {
  assert.equal((await call("/api/me", { as: "ravi@x.com", claims: asha })).username, null);
  assert.equal((await call("/api/links", { as: "ravi@x.com", claims: asha })).status, 403);
});
test("only the admin can create, edit, list and delete direct links", async () => {
  const body = { code: "w3t", longUrl: "https://tools.test/", direct: true };
  assert.equal((await save("asha@x.com", body, asha)).status, 403);
  assert.equal((await save(undefined, { ...body, ...GUEST })).status, 401);
  assert.equal((await save("owner@x.com", body)).status, 200);
  assert.equal((await go("/w3t")).headers.get("location"), "https://tools.test/");
  assert.equal((await save("owner@x.com", body)).status, 409);
  assert.equal((await save("owner@x.com", { ...body, longUrl: "https://new.test/", update: true })).status, 200);
  assert.equal((await save("owner@x.com", { ...body, code: "api" })).status, 400);
  await kv.put("old", "https://typed-in-dashboard.test/");
  const { links } = await call("/api/links", { as: "owner@x.com", claims: { name: "owner.x" } });
  assert.deepEqual(links.map((l) => [l.code, l.direct, l.longUrl]), [["old", true, "https://typed-in-dashboard.test/"], ["w3t", true, "https://new.test/"]]);
  const del = { code: "w3t", direct: true };
  assert.equal((await call("/api/links/delete", { as: "asha@x.com", claims: asha, body: del })).status, 403);
  for (const code of ["account:asha1", "asha1/notes"])
    assert.equal((await call("/api/links/delete", { as: "owner@x.com", body: { code, direct: true } })).status, 400);
  assert.equal((await call("/api/links/delete", { as: "owner@x.com", body: del })).status, 200);
  assert.equal(await kv.get("w3t"), null);
});
test("admin's unregistered name is protected and registered on first sign in", async () => {
  await kv.put("owner.x/git", "https://git.test/");
  assert.equal((await call("/api/claim", { as: "new@x.com", body: { username: "owner.x" } })).status, 409);
  assert.equal((await call("/api/me", { as: "owner@x.com", claims: { name: "owner.x" } })).username, "owner.x");
  assert.equal(await kv.get("account:owner.x"), "owner@x.com");
});
test("claiming names", async () => {
  await kv.put("legacy5/a", "https://a.test/");
  for (const username of ["asha1", "legacy5", "admin9", "nonumber", "a/b1", "account:x1", ""])
    assert.equal((await call("/api/claim", { as: "new@x.com", body: { username } })).status, 409, username);
  assert.equal((await call("/api/claim", { as: "new@x.com", body: { username: "New7" } })).username, "new7");
  assert.equal((await call("/api/claim", { as: "new@x.com", body: { username: "second8" } })).username, "new7");
});
test("user limit applies to new links but not edits; edits keep the date", async () => {
  for (let i = 0; i < 9; i++) assert.equal((await save("asha@x.com", { code: `c${i}`, longUrl: "https://e.com" }, asha)).status, 200);
  assert.equal((await save("asha@x.com", { code: "c10", longUrl: "https://e.com" }, asha)).status, 403);
  const { link } = await save("asha@x.com", { code: "notes", longUrl: "https://e.com/2", update: true }, asha);
  assert.equal(link.date, "2026-01-01");
});
test("bad input is refused; Gujarati codes and very long URLs work", async () => {
  for (const longUrl of ["javascript:alert(1)", "nope", `${BASE}/asha1/notes`, ""])
    assert.equal((await save("asha@x.com", { code: "x", longUrl }, asha)).status, 400, longUrl);
  for (const code of ["a/b", "", "wp-x", "x.php", "a:b", "x".repeat(65)])
    assert.equal((await save("asha@x.com", { code, longUrl: "https://e.com" }, asha)).status, 400, code);
  const longUrl = "https://e.com/?q=" + "z".repeat(2000);
  assert.equal((await save("asha@x.com", { code: "પરિણામ", longUrl }, asha)).status, 200);
  assert.equal((await go("/asha1/" + encodeURIComponent("પરિણામ"))).headers.get("location"), longUrl);
  const { links } = await call("/api/links", { as: "asha@x.com", claims: asha });
  assert.equal(links.find((l) => l.code === "પરિણામ").longUrl, longUrl);
});
test("expiry can be set, kept and removed", async () => {
  const at = async () => (await kv.list({ prefix: "asha1/e" })).keys[0].expiration;
  await save("asha@x.com", { code: "e", longUrl: "https://e.com", expiresInDays: 7 }, asha);
  const first = await at();
  assert.ok(Math.abs(first - Date.now() / 1000 - 7 * 86400) < 10);
  await save("asha@x.com", { code: "e", longUrl: "https://e.com/2", update: true }, asha);
  assert.equal(await at(), first);
  await save("asha@x.com", { code: "e", longUrl: "https://e.com/2", update: true, expiresInDays: 0 }, asha);
  assert.equal(await at(), undefined);
});
test("guests: two links, seven days, deletable only with their key", async () => {
  const make = (code, extra) => save(undefined, { ...GUEST, code, longUrl: "https://e.com", ...extra });
  assert.equal((await make("a", { guestId: "asha1" })).status, 400);
  assert.equal((await make("a")).status, 200);
  assert.equal((await make("a")).status, 409);
  assert.equal((await make("a", { update: true })).status, 403);
  assert.equal((await make("b")).status, 200);
  assert.equal((await make("c")).status, 403);
  assert.ok((await kv.list({ prefix: "guest_ab12/" })).keys.every((k) => k.expiration));
  const del = (extra) => call("/api/links/delete", { body: { ...GUEST, code: "a", ...extra } });
  assert.equal((await del({ guestKey: "b".repeat(32) })).status, 403);
  assert.equal((await del({ guestId: "asha1", code: "notes" })).status, 401);
  assert.equal((await del()).status, 200);
});
test("clicks are counted, HEAD is not, and a deleted code starts from zero", async () => {
  const clicks = async () => (await call("/api/links", { as: "asha@x.com", claims: asha })).links.find((l) => l.code === "k")?.clicks;
  await save("asha@x.com", { code: "k", longUrl: "https://e.com" }, asha);
  await go("/asha1/k"); await go("/asha1/k"); await go("/asha1/k", { method: "HEAD" });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await clicks(), 2);
  await call("/api/links/delete", { as: "asha@x.com", claims: asha, body: { code: "k" } });
  await save("asha@x.com", { code: "k", longUrl: "https://e.com" }, asha);
  assert.equal(await clicks(), 0);
});
test("deleting an account removes its links and retires the name", async () => {
  await call("/api/account/delete", { as: "asha@x.com", claims: asha, body: {} });
  assert.equal((await go("/asha1/notes")).status, 404);
  assert.equal(await kv.get("account:asha1"), "deleted");
  assert.equal((await call("/api/claim", { as: "new@x.com", body: { username: "asha1" } })).status, 409);
  assert.equal((await call("/api/me", { as: "ravi@x.com", claims: ravi })).username, "ravi2");
});

const owner = (path, body) => call(path, { as: "owner@x.com", claims: { name: "owner.x" }, body });
const limits = (username, linkLimit, directLimit) => owner("/api/admin/limits", { username, linkLimit, directLimit });

test("admin pages and actions are closed to everyone else", async () => {
  for (const as of [undefined, "asha@x.com"]) {
    const status = as ? 403 : 401;
    for (const path of ["add", "rename", "block", "dismiss"])
      assert.equal((await call(`/api/admin/${path}`, { as, claims: asha, body: { username: "ravi2", newName: "x1", blocked: true } })).status, status, path);
    assert.equal((await call("/api/admin", { as, claims: asha })).status, status);
    assert.equal((await call("/api/admin/limits", { as, claims: asha, body: { username: "asha1", linkLimit: 99, directLimit: 99 } })).status, status);
    assert.equal((await call("/api/admin/delete", { as, claims: asha, body: { workspace: "asha1", code: "notes" } })).status, status);
  }
  assert.equal(await kv.get("plan:asha1"), null);
  assert.equal(await kv.get("asha1/notes"), "https://e.com/notes");
  await limits("asha1", 10, 3);
  assert.equal((await go("/plan:asha1")).status, 404);
});
test("a user given direct links can make that many, and manage only their own", async () => {
  const direct = (code, extra) => save("asha@x.com", { code, longUrl: "https://e.com", direct: true, ...extra }, asha);
  await kv.put("quiz", "https://quiz.test/");
  assert.equal((await direct("a1")).status, 403);
  assert.equal((await limits("asha1", 10, 2)).status, 200);
  assert.equal((await call("/api/me", { as: "asha@x.com", claims: asha })).directLimit, 2);
  for (const [code, status] of [["quiz", 409], ["ravi2", 409], ["admin", 400], ["a1", 200], ["a2", 200], ["a3", 403]])
    assert.equal((await direct(code)).status, status, code);
  assert.equal((await direct("quiz", { update: true })).status, 403);
  assert.equal((await direct("a1", { update: true, longUrl: "https://e.com/2" })).status, 200);
  const remove = (as, claims, code) => call("/api/links/delete", { as, claims, body: { code, direct: true } });
  assert.equal((await remove("asha@x.com", asha, "quiz")).status, 403);
  assert.equal((await remove("ravi@x.com", ravi, "a1")).status, 403);
  // The admin's own list leaves out other people's direct links; hers leaves out the admin's.
  const codes = async (as, claims) => (await call("/api/links", { as, claims })).links.filter((l) => l.direct).map((l) => l.code);
  assert.deepEqual(await codes("owner@x.com", { name: "owner.x" }), ["quiz"]);
  assert.deepEqual(await codes("asha@x.com", asha), ["a1", "a2"]);
  // An admin edit keeps the owner. Lowering the limit keeps links working and manageable.
  await save("owner@x.com", { code: "a1", longUrl: "https://e.com/3", direct: true, update: true });
  await limits("asha1", 10, 0);
  assert.deepEqual(await codes("asha@x.com", asha), ["a1", "a2"]);
  assert.equal((await go("/a1")).headers.get("location"), "https://e.com/3");
  assert.equal((await remove("asha@x.com", asha, "a1")).status, 200);
  assert.equal((await direct("a1")).status, 403);
  await call("/api/account/delete", { as: "asha@x.com", claims: asha, body: {} });
  assert.equal(await kv.get("a2"), null);
  assert.equal(await kv.get("plan:asha1"), null);
  assert.equal(await kv.get("quiz"), "https://quiz.test/");
});
test("custom link limits apply, and bad limits are refused", async () => {
  await limits("asha1", 1, 0);
  assert.equal((await save("asha@x.com", { code: "n", longUrl: "https://e.com" }, asha)).status, 403);
  await limits("asha1", 2, 0);
  assert.equal((await save("asha@x.com", { code: "n", longUrl: "https://e.com" }, asha)).status, 200);
  await limits("ravi2", 0, 0);
  assert.equal((await save("ravi@x.com", { code: "n", longUrl: "https://e.com" }, ravi)).status, 403);
  for (const bad of [-1, 1.5, "5", 501, null, undefined]) assert.equal((await limits("asha1", 10, bad)).status, 400, String(bad));
  assert.equal((await limits("nobody9", 10, 3)).status, 404);
});
test("admin sees every link and user, and can delete any link but no records", async () => {
  await kv.put("quiz", "https://quiz.test/");
  await kv.put("Old Name/x", "https://old.test/");
  await kv.put("account:gone3", "deleted");
  await save(undefined, { ...GUEST, code: "g", longUrl: "https://e.com" });
  await go("/asha1/notes");
  await new Promise((r) => setTimeout(r, 100));
  const { links, users } = await owner("/api/admin");
  assert.deepEqual(links.map((l) => `${l.workspace}/${l.code}`).sort(), ["@root/quiz", "Old Name/x", "asha1/notes", "guest_ab12/g"]);
  assert.ok(links.find((l) => l.code === "notes").clicks >= 1);
  assert.deepEqual(users.map((u) => [u.username, u.email]).sort(), [["Old Name", null], ["asha1", "asha@x.com"], ["ravi2", "ravi@x.com"]]);
  const del = (workspace, code) => owner("/api/admin/delete", { workspace, code });
  for (const l of links) assert.equal((await del(l.workspace, l.code)).status, 200);
  assert.equal((await owner("/api/admin")).links.length, 0);
  for (const [w, c] of [["@root", "account:asha1"], ["@root", "asha1/x"], ["account:asha1", "x"], ["", "x"], ["asha1", ""]])
    assert.equal((await del(w, c)).status, 400, `${w}|${c}`);
  assert.equal(await kv.get("account:asha1"), "asha@x.com");
});

const add = (email, username, extra) => owner("/api/admin/add", { email, username, linkLimit: 10, directLimit: 3, ...extra });
test("admin sets up a custom name by email, ready at first sign in", async () => {
  assert.equal((await add("Meera@X.com", "meera.david")).status, 200);
  for (const [email, name, status] of [["meera@x.com", "other", 409], ["asha@x.com", "asha.new", 409], ["z@x.com", "ravi2", 409], ["bad", "zed", 400], ["z@x.com", "a/b", 400]])
    assert.equal((await add(email, name)).status, status, `${email} ${name}`);
  assert.equal((await call("/api/me", { as: "thief@x.com", claims: { name: "meera.david" } })).username, null);
  const me = await call("/api/me", { as: "meera@x.com", claims: { name: "Meera D" } });
  assert.deepEqual([me.username, me.directLimit], ["meera.david", 3]);
  assert.equal(await kv.get("invite:meera@x.com"), null);
  assert.equal((await call("/api/me", { as: "meera@x.com", claims: { name: "Meera D" } })).username, "meera.david");
});
test("a name from before registration can be given back to its user", async () => {
  await kv.put("Old Name/x", "https://old.test/"); await kv.put("legacy/x", "https://old.test/");
  assert.equal((await add("leg@x.com", "legacy")).status, 200);
  assert.deepEqual((await call("/api/links", { as: "leg@x.com" })).links.map((l) => l.code), ["x"]);
});
test("renaming keeps old addresses, clicks, limits, direct links and sign in", async () => {
  await call("/api/me", { as: "asha@x.com", claims: asha });
  await limits("asha1", 7, 2);
  await save("asha@x.com", { code: "vip", longUrl: "https://vip.test", direct: true }, asha);
  await save("asha@x.com", { code: "e", longUrl: "https://e.com", expiresInDays: 5 }, asha);
  await go("/asha1/notes"); await new Promise((r) => setTimeout(r, 100));
  const before = (await call("/api/links", { as: "asha@x.com", claims: asha })).links;
  const rename = (username, newName) => owner("/api/admin/rename", { username, newName });
  assert.equal((await rename("asha1", "ravi2")).status, 409);
  assert.equal((await rename("nobody", "x1")).status, 404);
  assert.equal((await rename("asha1", "asha.patel")).status, 200);
  for (const p of ["/asha1/notes", "/asha.patel/notes"]) assert.equal((await go(p)).headers.get("location"), "https://e.com/notes", p);
  const me = await call("/api/me", { as: "asha@x.com", claims: asha });
  assert.deepEqual([me.username, me.limit, me.directLimit], ["asha.patel", 7, 2]);
  const after = (await call("/api/links", { as: "asha@x.com", claims: asha })).links;
  assert.deepEqual(after.map((l) => [l.code, l.expires, l.date]), before.map((l) => [l.code, l.expires, l.date]));
  assert.ok(after.find((l) => l.code === "notes").clicks >= before.find((l) => l.code === "notes").clicks);
  assert.equal((await save("asha@x.com", { code: "vip", longUrl: "https://vip2.test", direct: true, update: true }, asha)).status, 200);
  assert.ok(!(await owner("/api/admin")).users.some((u) => u.username === "asha1"));
  assert.equal((await call("/api/claim", { as: "new@x.com", body: { username: "asha1" } })).status, 409);
  assert.equal((await rename("asha.patel", "asha1")).status, 200);
  assert.equal((await call("/api/me", { as: "asha@x.com", claims: asha })).username, "asha1");
  assert.equal((await go("/asha.patel/notes")).status, 302);
});
test("blocking turns off every link of a user and stops changes, and can be undone", async () => {
  await limits("asha1", 10, 1);
  await save("asha@x.com", { code: "vip", longUrl: "https://vip.test", direct: true }, asha);
  const block = (username, blocked) => owner("/api/admin/block", { username, blocked });
  assert.equal((await block("owner.x", true)).status, 400);
  assert.equal((await block("asha1", true)).status, 200);
  for (const p of ["/asha1/notes", "/vip"]) assert.equal((await go(p)).status, 403, p);
  assert.equal((await save("asha@x.com", { code: "n", longUrl: "https://e.com" }, asha)).status, 403);
  assert.equal((await call("/api/links/delete", { as: "asha@x.com", claims: asha, body: { code: "notes" } })).status, 403);
  assert.equal((await call("/api/account/delete", { as: "asha@x.com", claims: asha, body: {} })).status, 403);
  assert.equal((await call("/api/me", { as: "asha@x.com", claims: asha })).blocked, true);
  assert.equal((await owner("/api/admin")).users.find((u) => u.username === "asha1").blocked, true);
  await block("asha1", false);
  for (const p of ["/asha1/notes", "/vip"]) assert.equal((await go(p)).status, 302, p);
});
test("anyone can report a link; the admin sees it once and can dismiss or delete it", async () => {
  await kv.put("quiz", "https://quiz.test/");
  const report = (link, extra) => call("/api/report", { body: { link, reason: "scam", ...extra } });
  for (const [link, status] of [["nano.test/asha1/notes", 200], ["https://nano.test/ASHA1/notes", 200], ["nano.test/quiz", 200], ["nano.test/none", 404], ["nano.test/account:asha1", 404], ["evil.test/x", 400], ["", 400]])
    assert.equal((await report(link, { details: "Asks for my bank PIN" })).status, status, link);
  assert.equal((await report("nano.test/quiz", { reason: "zzz" })).status, 400);
  assert.equal((await owner("/api/me")).reports, 2);
  const { reports } = await owner("/api/admin");
  assert.deepEqual(reports.map((r) => [r.link, r.count]).sort(), [["asha1/notes", 2], ["quiz", 1]]);
  assert.equal(reports[0].details, "Asks for my bank PIN");
  await owner("/api/admin/dismiss", { link: "quiz" });
  await owner("/api/admin/rename", { username: "asha1", newName: "asha" });
  assert.deepEqual((await owner("/api/admin")).reports.map((r) => [r.link, r.count]), [["asha/notes", 2]]);
  await owner("/api/admin/delete", { workspace: "asha", code: "notes" });
  assert.equal((await owner("/api/me")).reports, 0);
  assert.equal(await kv.get("quiz"), "https://quiz.test/");
});
