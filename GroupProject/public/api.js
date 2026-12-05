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
    },
    body: body ? JSON.stringify(body) : undefined,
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

// RT-1: poll the room ~1/s. The server answers { unchanged: true } when nothing happened since `version`,
// so onState only fires for real changes. Returns { stop, refresh }.
// This is deliberately separate from board.html's loop, which pauses while inputs are focused (VOTE-11).
function pollRoom(onState, { intervalMs = 1000, onError } = {}) {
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
    stop() { stopped = true; clearTimeout(timer); },
    refresh() { version = -1; clearTimeout(timer); tick(); },   // pull the full state right now (after an action)
  };
}

// ---- Leave detection (LOBBY-8) ----
// navigator.sendBeacon can't set headers, so identity travels in the JSON body.
// Pages that count as "present" set window.PRESENCE_PAGE = true (board/lobby/game); room pages also set ROOM_PAGE.
//  - moving between lobby <-> game: nothing is sent (you stay in the room)
//  - leaving a room page for another page of the app (e.g. the board): leave the room, stay online
//  - closing / reloading the tab: leave + go offline (the server keeps your place for ~15s so a reload is harmless)
const ROOM_PAGES = ["/lobby.html", "/game.html"];
let navTarget = null;
const go = (url) => { navTarget = new URL(url, location.href).pathname; location.href = url; };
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
  const payload = { project: sessionStorage.getItem("project"), user: sessionStorage.getItem("user"), client: clientId(), offline };
  navigator.sendBeacon("/api/room/leave", new Blob([JSON.stringify(payload)], { type: "application/json" }));
});
