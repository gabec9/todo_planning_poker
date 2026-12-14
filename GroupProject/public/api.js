// Tiny fetch wrapper. Session = sessionStorage (project + user name + a per-tab client id).
// LOBBY-10: every tab gets its own random id, sent as x-client, so two people can't end up sharing one name.
function clientId() {
  let c = sessionStorage.getItem("client");
  if (!c) {
    c = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36);
    sessionStorage.setItem("client", c);
  }
  return c;
}

async function api(path, method = "GET", body) {
  const res = await fetch(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "x-project": sessionStorage.getItem("project") || "",
      "x-user": sessionStorage.getItem("user") || "",
      "x-client": clientId(),
      "x-token": sessionStorage.getItem("token") || "",   // API-11: access token of a password-protected game
    },
    body: path === "/api/room/join"
  ? JSON.stringify({
      ...body,
      avatar: sessionStorage.getItem("avatar")
    })
  : body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch (e) { /* empty body */ }
  if (!res.ok) {
    const err = new Error(data.error || "Request failed");
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const hasSession = () => !!(sessionStorage.getItem("project") && sessionStorage.getItem("user"));

// Send the user to the login page when this tab has no session.
function requireSession() {
  if (hasSession()) return true;
  location.href = "login.html";
  return false;
}

// Saves what /api/login (or /api/projects) returned so the other pages can use it.
function saveSession(r) {
  sessionStorage.setItem("project", r.project);
  sessionStorage.setItem("user", r.user);
  if (r.token) sessionStorage.setItem("token", r.token); else sessionStorage.removeItem("token");
}

// RT-1: poll the room ~1/s. The server answers { unchanged: true } when nothing happened since `version`,
// so onState only fires for real changes. Returns { stop, refresh }.
// This is deliberately separate from board.html's loop, which pauses while inputs are focused (VOTE-11).
function pollRoomHttp(onState, { intervalMs = 1000, onError } = {}) {
  let version = -1, stopped = false, timer = null, busy = false;
  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      const s = await api("/api/room?since=" + version);
      if (!s.unchanged) { version = s.version; onState(s); }
    } catch (e) {
      if (onError) onError(e);
    } finally {
      busy = false;
      if (!stopped) { clearTimeout(timer); timer = setTimeout(tick, intervalMs); }
    }
  }
  tick();
  return {
    mode: "poll",
    stop() { stopped = true; clearTimeout(timer); },
    refresh() { version = -1; clearTimeout(timer); tick(); },   // pull the full state right now (after an action)
  };
}

// RT-2: the server pushes room state over Server-Sent Events (GET /api/events). EventSource can't send headers,
// so the identity goes in the query string. If the stream can't be opened, or drops for good, this quietly
// switches to polling (pollRoomHttp), so pages never need to know which one is running.
// Set window.PP_NO_SSE = true (or sessionStorage "noSse" = "1") to force polling, e.g. behind a buffering proxy.
function pollRoom(onState, opts = {}) {
  const sseOff = window.PP_NO_SSE || sessionStorage.getItem("noSse") === "1" || !window.EventSource;
  if (sseOff) return pollRoomHttp(onState, opts);

  const { onError } = opts;
  let es = null, fallback = null, stopped = false, gotMessage = false, errors = 0;
  // the same version can arrive twice (pushed + refresh()) and a slow refresh can be older than a push: deliver each once, in order
  let lastVersion = -1;
  const deliver = (s) => { if (stopped || typeof s.version !== "number" || s.version <= lastVersion) return; lastVersion = s.version; onState(s); };
  const q = new URLSearchParams({
    project: sessionStorage.getItem("project") || "", user: sessionStorage.getItem("user") || "",
    client: clientId(), token: sessionStorage.getItem("token") || "",
  });
  function toPolling() {
    if (es) { es.close(); es = null; }
    if (!stopped && !fallback) { fallback = pollRoomHttp(onState, opts); handle.mode = "poll"; }
  }
  es = new EventSource("/api/events?" + q.toString());
  es.onmessage = (ev) => {
    gotMessage = true; errors = 0;
    let s = null;
    try { s = JSON.parse(ev.data); } catch (e) { return; /* ignore a bad frame */ }
    deliver(s);
  };
  // the server refused us (name taken, signed out, ...): report it like a failed poll would, and stop
  es.addEventListener("fail", (ev) => {
    let info = {};
    try { info = JSON.parse(ev.data); } catch (e) { /* ignore */ }
    if (es) { es.close(); es = null; }
    stopped = true;
    const err = new Error(info.error || "Disconnected"); err.status = info.status;
    if (onError) onError(err);
  });
  es.onerror = () => {
    errors++;
    // never connected, closed for good, or flapping: polling is the safe choice
    if (!gotMessage || (es && es.readyState === EventSource.CLOSED) || errors >= 3) toPolling();
  };
  const handle = {
    mode: "sse",
    stop() { stopped = true; if (es) es.close(); if (fallback) fallback.stop(); },
    refresh() {
      if (fallback) return fallback.refresh();
      // a one-off full fetch right after an action (the stream will also push the change)
      api("/api/room").then(deliver).catch((e) => { if (onError) onError(e); });
    },
  };
  return handle;
}

// ---- Leave detection (LOBBY-8) ----
// navigator.sendBeacon can't set headers, so identity travels in the JSON body.
// Pages that count as "present" set window.PRESENCE_PAGE = true (board/lobby/game); room pages also set ROOM_PAGE.
//  - moving between lobby <-> game: nothing is sent (you stay in the room)
//  - leaving a room page for another page of the app (e.g. the board): leave the room, stay online
//  - closing / reloading the tab: leave + go offline (the server keeps your place for ~15s so a reload is harmless)
const ROOM_PAGES = ["/lobby.html", "/game.html"];
let navTarget = null;
// go() ignores a second call for the page we're already heading to (two state updates can both say "go to the game")
const go = (url) => {
  const target = new URL(url, location.href);
  if (navTarget === target.pathname && location.pathname !== target.pathname) return;
  navTarget = target.pathname;
  location.href = url;
};
document.addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest("a[href]");
  if (a && a.origin === location.origin && (!a.target || a.target === "_self")) navTarget = a.pathname;
});
window.addEventListener("pagehide", () => {
  if (!window.PRESENCE_PAGE || !hasSession()) return;
  const toRoomPage = navTarget && ROOM_PAGES.some(p => navTarget.endsWith(p));
  if (toRoomPage) return;
  const offline = !navTarget;
  if (navTarget && !window.ROOM_PAGE) return;          // board -> somewhere else: nothing to leave
  const payload = { project: sessionStorage.getItem("project"), user: sessionStorage.getItem("user"), client: clientId(),
    token: sessionStorage.getItem("token") || "", offline };
  navigator.sendBeacon("/api/room/leave", new Blob([JSON.stringify(payload)], { type: "application/json" }));
});
