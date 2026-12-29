"use strict";

const ENGINE = "https://nano-url.org";
const HOST = "nano-url.org";
const DAY = 86400000;

// This Firebase config is public by design. The engine checks every sign-in itself.
firebase.initializeApp({
  apiKey: "AIzaSyD6_ZBQab43S37B_gNP0_Y3izgb9eADHOg",
  authDomain: "url-shortener-logins.firebaseapp.com",
  projectId: "url-shortener-logins",
  storageBucket: "url-shortener-logins.firebasestorage.app",
  messagingSenderId: "843163351310",
  appId: "1:843163351310:web:a97a5528bf71377497ff5f",
});
const auth = firebase.auth();

const $ = (id) => document.getElementById(id);
const state = { user: null, username: null, isAdmin: false, limit: 2, directLimit: 0, links: [], session: 0, view: "mine", admin: null };

// ---------- Small helpers ----------

function showError(id, message) {
  $(id).textContent = message || "";
  $(id).hidden = !message;
}
function toast(message) {
  $("toast").textContent = message;
  $("toast").classList.add("on");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $("toast").classList.remove("on"), 2500);
}
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Link copied");
  } catch {
    window.prompt("Copy this link:", text);
  }
}
/** Disables a button while its work runs, so nothing is sent twice. */
async function busy(button, work) {
  button.disabled = true;
  try { return await work(); } finally { button.disabled = false; }
}
function confirmAction(title, text, yes) {
  const dialog = $("confirmDialog");
  $("confirmTitle").textContent = title;
  $("confirmText").textContent = text;
  $("confirmYes").textContent = yes;
  dialog.returnValue = "no";
  dialog.showModal();
  return new Promise((done) => dialog.addEventListener("close", () => done(dialog.returnValue === "yes"), { once: true }));
}
async function api(path, body) {
  const headers = {};
  if (state.user) headers.Authorization = `Bearer ${await state.user.getIdToken()}`;
  if (body) headers["Content-Type"] = "application/json";
  let res, data;
  try {
    res = await fetch(ENGINE + path, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body) });
    data = await res.json();
  } catch {
    throw new Error("Could not reach nano-url.org. Check your connection and try again.");
  }
  if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}

// ---------- Guest links live in this browser ----------

const guest = {
  id() {
    let id = (localStorage.getItem("shortlink_guest_id") || "").replace(/^(guest_|temp_link_|g_)/, "");
    if (!/^[a-z0-9]{4,12}$/.test(id)) {
      id = this.random(4);
      localStorage.setItem("shortlink_guest_id", id);
    }
    return `guest_${id}`;
  },
  key() {
    let key = localStorage.getItem("SLP_Guest_Key");
    if (!key) localStorage.setItem("SLP_Guest_Key", (key = this.random(16)));
    return key;
  },
  random: (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join(""),
  credentials() { return { guestId: this.id(), guestKey: this.key() }; },
  stored() {
    try {
      const all = JSON.parse(localStorage.getItem("SLP_Guest_Links") || "[]");
      return all.filter((l) => !l.timestamp || Date.now() - l.timestamp < 7 * DAY);
    } catch { return []; }
  },
  save(list) { localStorage.setItem("SLP_Guest_Links", JSON.stringify(list)); },
  links() {
    return this.stored().map((l) => ({
      code: l.shortcode, longUrl: l.longUrl, direct: false, clicks: null,
      expires: l.timestamp ? (l.timestamp + 7 * DAY) / 1000 : null,
    }));
  },
};

// ---------- Links ----------

const workspace = () => (state.user ? state.username : guest.id());
const canDirect = () => state.isAdmin || state.directLimit > 0;
const isDirect = () => canDirect() && document.querySelector("[name=kind]:checked").value === "direct";
const pathOf = (link) => (link.direct ? link.code : `${link.workspace ?? workspace()}/${link.code}`);
const shortUrl = (link) => `${ENGINE}/${pathOf(link)}`;
const day = (value) => new Date(value).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function describe(link) {
  const parts = [];
  if (link.owner) parts.push(`By ${link.owner}`);
  if (link.clicks !== null) parts.push(link.clicks === 1 ? "1 click" : `${link.clicks} clicks`);
  if (link.date) parts.push(`Made ${day(link.date)}`);
  if (link.expires) parts.push(`Expires ${day(link.expires * 1000)}`);
  return parts.join(" · ");
}

const kindOf = (link) => (link.direct ? "direct" : link.workspace?.startsWith("guest_") ? "guest" : "user");

function linkRow(link) {
  const row = $("linkRow").content.cloneNode(true).firstElementChild;
  const short = row.querySelector(".short"), long = row.querySelector(".long");
  short.textContent = `${HOST}/${pathOf(link)}`;
  short.href = shortUrl(link);
  long.textContent = long.title = link.longUrl;
  if (/^https?:/i.test(link.longUrl)) long.href = link.longUrl;
  row.querySelector(".meta").textContent = describe(link);
  // Other people's links can be checked and removed by the admin, not rewritten.
  if (!state.user || link.workspace) row.querySelector("[data-act=edit]").remove();
  for (const button of row.querySelectorAll("[data-act]")) {
    button.setAttribute("aria-label", `${button.textContent}: ${pathOf(link)}`);
    button.onclick = () => rowActions[button.dataset.act](link);
  }
  return row;
}

function userRow(user) {
  const row = $("userRow").content.cloneNode(true).firstElementChild;
  const own = state.admin.links.filter((l) => l.workspace === user.username).length;
  const direct = state.admin.links.filter((l) => l.owner === user.username).length;
  row.querySelector(".short").textContent = user.username;
  row.querySelector(".long").textContent = user.email || "No email on record. This name was used before names were registered.";
  const isMe = user.username === state.username; // the admin has no limits
  row.querySelector(".meta").textContent = isMe ? "This is you. No limits." : `${own} of ${user.linkLimit} links · ${direct} of ${user.directLimit} direct links`;
  const [links, limits] = row.querySelectorAll("[data-act]");
  links.onclick = () => setView("all", user.username);
  limits.onclick = () => openLimits(user);
  if (!user.email || isMe) limits.remove();
  for (const button of row.querySelectorAll("[data-act]")) button.setAttribute("aria-label", `${button.textContent}: ${user.username}`);
  return row;
}

/** The links on screen, after search, filter and order. */
function visibleLinks() {
  const query = $("search").value.trim().toLowerCase();
  const all = state.view === "all";
  const list = (all ? state.admin.links : state.links).filter((l) =>
    `${pathOf(l)} ${l.longUrl} ${l.owner || ""}`.toLowerCase().includes(query) &&
    (!all || !$("kindFilter").value || kindOf(l) === $("kindFilter").value));
  if (all && $("sort").value === "clicks") list.sort((a, b) => (b.clicks || 0) - (a.clicks || 0));
  return list;
}

function renderLinks() {
  const { view } = state;
  if (view !== "mine" && !state.admin) return;
  const query = $("search").value.trim().toLowerCase();
  let shown, total, row;
  if (view === "users") {
    shown = state.admin.users.filter((u) => `${u.username} ${u.email || ""}`.toLowerCase().includes(query));
    [total, row] = [state.admin.users.length, userRow];
    $("linkCount").textContent = total;
  } else {
    shown = visibleLinks();
    [total, row] = [(view === "all" ? state.admin.links : state.links).length, linkRow];
    const direct = state.links.filter((l) => l.direct).length;
    $("linkCount").textContent = view === "all" || !state.limit
      ? (shown.length < total ? `${shown.length} of ${total}` : total || "")
      : `${total - direct} of ${state.limit}${state.directLimit || direct ? `, ${direct} of ${state.directLimit} direct` : ""}`;
  }
  $("links").replaceChildren(...shown.map(row));
  $("search").hidden = view === "mine" && total < 5 && !query;
  $("kindFilter").hidden = $("sort").hidden = view !== "all";
  $("exportBtn").hidden = !total || view === "users";
  $("retryBtn").hidden = true;
  $("linksMessage").hidden = shown.length > 0;
  $("linksMessage").textContent = total ? "Nothing matches your search." : view === "mine" ? "No links yet. Make your first one above." : "Nothing here yet.";
}

function setView(view, search = "") {
  state.view = view;
  for (const button of $("views").children) button.setAttribute("aria-pressed", button.dataset.view === view);
  $("linksTitle").firstChild.textContent = { mine: "Your links ", all: "All links ", users: "Users " }[view];
  $("search").value = search;
  $("kindFilter").value = "";
  if (view === "mine") return renderLinks();
  loadAdmin();
}
$("views").onclick = (event) => event.target.dataset.view && setView(event.target.dataset.view);

/** Loaded once per visit, then kept up to date here, because a fresh listing can lag by a minute. */
async function loadAdmin() {
  if (state.admin) return renderLinks();
  const session = state.session;
  $("links").replaceChildren();
  $("linkCount").textContent = "";
  for (const id of ["search", "kindFilter", "sort", "exportBtn", "retryBtn"]) $(id).hidden = true;
  $("linksMessage").textContent = "Loading…";
  $("linksMessage").hidden = false;
  try {
    const admin = await api("/api/admin");
    if (session !== state.session) return;
    admin.links.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
    admin.users.sort((a, b) => a.username.localeCompare(b.username));
    state.admin = admin;
    renderLinks();
  } catch (error) {
    if (session !== state.session || state.view === "mine") return;
    $("linksMessage").textContent = error.message;
    $("retryBtn").hidden = false;
  }
}

let limitsFor = null;
function openLimits(user) {
  limitsFor = user;
  showError("limitsError");
  $("limitsUser").textContent = user.username;
  $("directLimit").value = user.directLimit;
  $("linkLimit").value = user.linkLimit;
  $("limitsDialog").showModal();
}
$("limitsForm").onsubmit = (event) => {
  event.preventDefault();
  showError("limitsError");
  const user = limitsFor, directLimit = $("directLimit").valueAsNumber, linkLimit = $("linkLimit").valueAsNumber;
  busy($("limitsForm").querySelector("[type=submit]"), async () => {
    try {
      Object.assign(user, await api("/api/admin/limits", { username: user.username, directLimit, linkLimit }));
      renderLinks();
      $("limitsDialog").close();
      toast("Limits saved. They can take a minute to apply.");
    } catch (error) { showError("limitsError", error.message); }
  });
};

async function loadLinks() {
  const session = state.session;
  try {
    let links;
    if (state.user) {
      links = (await api("/api/links")).links;
      links.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
    } else links = guest.links().reverse();
    if (session !== state.session) return; // signed in or out while loading
    state.links = links;
    renderLinks();
  } catch (error) {
    if (session !== state.session) return;
    $("linksMessage").textContent = error.message;
    $("linksMessage").hidden = $("retryBtn").hidden = false;
  }
}

const rowActions = {
  copy: (link) => copy(shortUrl(link)),
  qr: (link) => openQr(link),
  edit: (link) => openEdit(link),
  async delete(link) {
    if (!(await confirmAction("Delete this link?", `${HOST}/${pathOf(link)} will stop working for everyone.`, "Delete link"))) return;
    try {
      try {
        if (link.workspace) await api("/api/admin/delete", { workspace: link.workspace, code: link.code });
        else await api("/api/links/delete", { code: link.code, direct: link.direct, ...(!state.user && guest.credentials()) });
      } catch (error) {
        // Guest links made before this version have no key. They expire on their own.
        if (state.user || !/browser that made it/.test(error.message)) throw error;
      }
      if (!state.user) guest.save(guest.stored().filter((l) => l.shortcode !== link.code));
      const others = (l) => pathOf(l) !== pathOf(link);
      state.links = state.links.filter(others);
      if (state.admin) state.admin.links = state.admin.links.filter(others);
      renderLinks();
      toast("Link deleted");
    } catch (error) { toast(error.message); }
  },
};

function updatePrefix() {
  $("prefix").textContent = isDirect() ? `${HOST}/` : `${HOST}/${workspace() || "your-name"}/`;
}

$("createForm").onsubmit = (event) => {
  event.preventDefault();
  showError("createError");
  const longUrl = normaliseUrl($("longUrl")), code = $("code").value.trim();
  if (!longUrl || !code) return showError("createError", "Fill in the long address and the short code.");
  if (state.user && !state.username && !isDirect()) {
    showError("createError", "Choose your link name below first.");
    return $("claimName").focus();
  }
  busy(event.submitter || $("createForm").querySelector("[type=submit]"), async () => {
    try {
      const body = { code, longUrl, direct: isDirect() };
      if (state.user) body.expiresInDays = Number($("expiry").value);
      else Object.assign(body, guest.credentials());
      const { link } = await api("/api/links/save", body);
      link.clicks = state.user ? 0 : null;
      if (!state.user) {
        guest.save([...guest.stored().filter((l) => l.shortcode !== link.code),
          { shortcode: link.code, longUrl: link.longUrl, timestamp: Date.now() }]);
      }
      // Shown straight away: a fresh listing can lag by up to a minute.
      state.links.unshift(link);
      state.admin = null;
      setView("mine");
      $("createForm").reset();
      updatePrefix();
      $("resultLink").textContent = `${HOST}/${pathOf(link)}`;
      $("resultLink").href = shortUrl(link);
      $("resultCopy").onclick = () => copy(shortUrl(link));
      $("resultQr").onclick = () => openQr(link);
      $("result").hidden = false;
    } catch (error) { showError("createError", error.message); }
  });
};
/** Adds https:// when someone types just "example.com". */
function normaliseUrl(input) {
  const value = input.value.trim();
  if (value && !/^[a-z][a-z0-9+.-]*:/i.test(value)) input.value = `https://${value}`;
  return input.value.trim();
}
$("kindField").onchange = updatePrefix;
$("search").oninput = $("kindFilter").onchange = $("sort").onchange = renderLinks;
$("retryBtn").onclick = () => (state.view === "mine" ? start(state.user) : loadAdmin());

let editing = null;
function openEdit(link) {
  editing = link;
  showError("editError");
  $("editShort").textContent = `${HOST}/${pathOf(link)}`;
  $("editUrl").value = link.longUrl;
  const options = [...$("expiry").options].map((o) => new Option(o.text, o.value));
  if (link.expires) options.unshift(new Option(`Keep: ${day(link.expires * 1000)}`, "keep"));
  $("editExpiry").replaceChildren(...options);
  $("editExpiry").selectedIndex = 0;
  $("editDialog").showModal();
}
$("editForm").onsubmit = (event) => {
  event.preventDefault();
  showError("editError");
  const target = editing;
  busy($("editForm").querySelector("[type=submit]"), async () => {
    try {
      const body = { code: target.code, longUrl: normaliseUrl($("editUrl")), direct: target.direct, update: true };
      if ($("editExpiry").value !== "keep") body.expiresInDays = Number($("editExpiry").value);
      Object.assign(target, (await api("/api/links/save", body)).link);
      state.admin = null;
      renderLinks();
      $("editDialog").close();
      toast("Changes saved. They can take a minute to reach everyone.");
    } catch (error) { showError("editError", error.message); }
  });
};

$("exportBtn").onclick = () => {
  const cell = (value) => {
    const text = String(value ?? "");
    // A leading = + - @ would run as a formula in Excel.
    return `"${(/^[=+\-@\t\r]/.test(text) ? "'" : "") + text.replace(/"/g, '""')}"`;
  };
  const rows = [["Short link", "Long URL", "Clicks", "Created", "Expires"],
    ...visibleLinks().map((l) => [shortUrl(l), l.longUrl, l.clicks, l.date, l.expires && new Date(l.expires * 1000).toISOString()])];
  // The BOM makes Excel read Gujarati text correctly.
  const blob = new Blob(["\ufeff" + rows.map((r) => r.map(cell).join(",")).join("\r\n")], { type: "text/csv" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "short-links.csv" });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

// ---------- QR codes, drawn on this device ----------

function drawQr(canvas, text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount(), margin = 4;
  const scale = Math.ceil(800 / (count + margin * 2));
  canvas.width = canvas.height = (count + margin * 2) * scale;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#000";
  for (let y = 0; y < count; y++)
    for (let x = 0; x < count; x++)
      if (qr.isDark(y, x)) ctx.fillRect((x + margin) * scale, (y + margin) * scale, scale, scale);
}
function openQr(link) {
  drawQr($("qrCanvas"), encodeURI(shortUrl(link)));
  $("qrText").textContent = `${HOST}/${pathOf(link)}`;
  $("qrDownload").href = $("qrCanvas").toDataURL("image/png");
  $("qrDownload").download = `qr-${link.code}.png`;
  $("qrDialog").showModal();
}

// ---------- Accounts ----------

async function start(user) {
  const session = ++state.session;
  const verified = user && (user.emailVerified || user.providerData[0]?.providerId !== "password");
  if (user && !verified) return auth.signOut();

  Object.assign(state, { user, username: null, isAdmin: false, limit: user ? 10 : 2, directLimit: 0, links: [], view: "mine", admin: null });
  $("links").replaceChildren();
  $("linkCount").textContent = "";
  $("search").value = "";
  $("linksTitle").firstChild.textContent = "Your links ";
  for (const button of $("views").children) button.setAttribute("aria-pressed", button.dataset.view === "mine");
  $("views").hidden = $("kindFilter").hidden = $("sort").hidden = true;
  $("result").hidden = $("claim").hidden = $("exportBtn").hidden = $("search").hidden = $("retryBtn").hidden = true;
  $("linksMessage").textContent = "Loading…";
  $("linksMessage").hidden = false;
  $("guestNote").hidden = !!user;
  $("expiryField").hidden = !user;
  $("kindField").hidden = true;
  $("accountBtn").hidden = false;
  $("accountBtn").textContent = user ? user.email : "Sign in";
  showError("createError");
  if (user) {
    $("signInDialog").close();
    $("accountEmail").textContent = user.email;
    try {
      const me = await api("/api/me");
      if (session !== state.session) return;
      Object.assign(state, me);
    } catch (error) {
      if (session !== state.session) return;
      $("linksMessage").textContent = error.message;
      $("retryBtn").hidden = false;
      return;
    }
    $("kindField").hidden = !canDirect();
    $("views").hidden = !state.isAdmin;
    // Only the admin starts on Direct; others have few of them to spend.
    for (const radio of document.querySelectorAll("[name=kind]"))
      radio.checked = radio.defaultChecked = (radio.value === "direct") === state.isAdmin;
    $("kindName").textContent = `${HOST}/${state.username || "your-name"}/code`;
  }
  updatePrefix();
  if (user && !state.username) {
    $("claim").hidden = false;
    $("linksMessage").textContent = "Your links will appear here once you have chosen a name.";
    return;
  }
  await loadLinks();
}
auth.onAuthStateChanged(start);

$("claimForm").onsubmit = (event) => {
  event.preventDefault();
  showError("claimError");
  busy($("claimForm").querySelector("[type=submit]"), async () => {
    try {
      const { username } = await api("/api/claim", { username: $("claimName").value });
      state.username = username;
      $("claim").hidden = true;
      $("kindName").textContent = `${HOST}/${username}/code`;
      updatePrefix();
      showError("createError");
      renderLinks();
      if (state.isAdmin) loadLinks();
      toast(`Your link name is ${username}`);
      // Kept in the profile so the engine can recognise the account by it too.
      await state.user.updateProfile({ displayName: username }).catch(() => {});
    } catch (error) { showError("claimError", error.message); }
  });
};

const AUTH_ERRORS = {
  "auth/invalid-email": "Enter a valid email address.",
  "auth/missing-password": "Enter your password.",
  "auth/weak-password": "Use at least 6 characters in the password.",
  "auth/email-already-in-use": "This email already has an account. Sign in instead.",
  "auth/invalid-credential": "The email or password is not right.",
  "auth/invalid-login-credentials": "The email or password is not right.",
  "auth/wrong-password": "The email or password is not right.",
  "auth/user-not-found": "The email or password is not right.",
  "auth/too-many-requests": "Too many tries. Wait a few minutes and try again.",
  "auth/popup-blocked": "Your browser blocked the Google window. Allow pop-ups and try again.",
  "auth/network-request-failed": "Could not connect. Check your internet and try again.",
};
function authMessage(message, ok = false) {
  $("authMessage").className = ok ? "ok" : "error";
  showError("authMessage", message);
}
async function tryAuth(button, work) {
  authMessage("");
  await busy(button, async () => {
    try { await work(); } catch (error) {
      if (["auth/popup-closed-by-user", "auth/cancelled-popup-request"].includes(error.code)) return;
      authMessage(AUTH_ERRORS[error.code] || error.message);
    }
  });
}
$("googleBtn").onclick = () =>
  tryAuth($("googleBtn"), () => auth.signInWithPopup(new firebase.auth.GoogleAuthProvider()));

$("emailForm").onsubmit = (event) => {
  event.preventDefault();
  const button = event.submitter || $("emailForm").querySelector("[value=in]");
  const email = $("email").value.trim(), password = $("password").value;
  if (!email || !password) return authMessage("Enter your email and password.");
  tryAuth(button, async () => {
    if (button.value === "up") {
      const { user } = await auth.createUserWithEmailAndPassword(email, password);
      await user.sendEmailVerification();
      await auth.signOut();
      return authMessage("Almost done. Open the link we emailed you, then sign in here.", true);
    }
    const { user } = await auth.signInWithEmailAndPassword(email, password);
    if (!user.emailVerified) {
      await auth.signOut();
      authMessage("Open the link we emailed you first, then sign in. Check your spam folder too.");
    }
  });
};
$("forgotBtn").onclick = () => {
  const email = $("email").value.trim();
  if (!email) return authMessage("Enter your email above, then choose Forgot password.");
  tryAuth($("forgotBtn"), async () => {
    await auth.sendPasswordResetEmail(email);
    authMessage("We emailed you a link to set a new password.", true);
  });
};
$("accountBtn").onclick = () => {
  showError("accountError");
  $(state.user ? "accountDialog" : "signInDialog").showModal();
};
$("signOutBtn").onclick = async () => {
  await auth.signOut();
  $("accountDialog").close();
};
$("deleteAccountBtn").onclick = async () => {
  showError("accountError");
  // Firebase only deletes accounts that signed in within 5 minutes. Check before
  // removing any links, so a refusal cannot leave the account half deleted.
  if (Date.now() - Date.parse(state.user.metadata.lastSignInTime) > 4 * 60000)
    return showError("accountError", "For your safety, sign out and sign in again, then delete the account within 4 minutes.");
  if (!(await confirmAction("Delete your account?", "All your links stop working and your link name cannot be used again. This cannot be undone.", "Delete account"))) return;
  await busy($("deleteAccountBtn"), async () => {
    try {
      const user = state.user;
      await api("/api/account/delete", {});
      await user.delete();
      $("accountDialog").close();
      toast("Your account was deleted");
    } catch (error) { showError("accountError", error.message); }
  });
};

// ---------- Dialogs ----------

document.addEventListener("click", (event) => {
  const opener = event.target.closest("[data-open]");
  if (opener) $(opener.dataset.open).showModal();
  else if (event.target.closest("[data-close]") || event.target.matches("dialog")) {
    // A click on the dialog element itself, outside its box, is a click on the backdrop.
    const dialog = event.target.closest("dialog"), box = dialog.getBoundingClientRect();
    const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    if (event.target.closest("[data-close]") || !inside) dialog.close();
  }
});
drawQr($("upiCanvas"), "upi://pay?pa=developer-supply@ptyes&pn=Short%20Link%20Pro%20Developer&cu=INR");
