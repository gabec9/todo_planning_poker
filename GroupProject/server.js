// Planning Poker - server. Run: npm install && npm start
// Room = project: every project has one poker room (project.session) with a waiting room (lobby),
// a game (playing) and an end screen (finished). Host = earliest-joined active participant, derived per request.
// NOTE (RT-4): handlers are synchronous read-modify-write of one JSON file - never put an `await`
// between db.read() and db.write() in a handler or two requests could interleave.
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const db = require("./db");

const app = express();
const fib = [0, 1, 2, 3, 5, 8, 13, 21, 40]; // Q1: 9 cards, same as the Figma vote-card row
app.use(express.json());

// ---- timing windows (ms) ----
const ONLINE_WINDOW_MS = 30 * 1000;  // shown as "online" on the board; also how long a name stays reserved
const ROOM_WINDOW_MS = 15 * 1000;    // room pages poll ~1/s; silence for this long = no longer in the room
const LEAVE_GRACE_MS = 15 * 1000;    // LOBBY-4: refreshing within this keeps your place in line
const EMPTY_RESET_MS = 20 * 1000;    // LOBBY-9: an empty room goes back to idle after this
const TOUCH_WRITE_MS = 3 * 1000;     // RT-5: room polls only persist lastSeen this often

// Return null, a valid Fibonacci number, or undefined
function parseEffort(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return fib.includes(n) ? n : undefined;
}

// -- HELPER FUNCTIONS --
const own = (obj, key) => (obj && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined);
const validUser = (name) => !!name && name.length <= 40 && name !== "__proto__";

function ensureProject(project) {
  return db.backfill(project);
}

function isFresh(user, windowMs, now = Date.now()) {
  return !!user.lastSeen && now - Date.parse(user.lastSeen) < windowMs;
}

// A participant = joined the waiting room, hasn't left, and is still polling.
function activeParticipants(project) {
  const now = Date.now();
  return Object.entries(project.users || {})
    .filter(([, user]) => user.joinSeq > 0 && !user.leftAt && isFresh(user, ROOM_WINDOW_MS, now))
    .sort((a, b) => a[1].joinSeq - b[1].joinSeq);
}

function hostOf(project) {
  const active = activeParticipants(project);
  return active.length ? active[0][0] : null;
}

// Does a (re)join keep the user's old joinSeq? (page refresh yes, long absence no)
function keepsPlace(user, now) {
  if (!(user.joinSeq > 0)) return false;
  if (user.leftAt) return now - Date.parse(user.leftAt) < LEAVE_GRACE_MS;
  return isFresh(user, ROOM_WINDOW_MS, now);
}

// LOBBY-10: same display name used by a different browser tab while the first is still around
function nameConflict(project, name, clientId, now = Date.now()) {
  const u = own(project.users, name);
  if (!u || !u.clientId || !clientId || u.clientId === clientId) return false;
  return isFresh(u, ONLINE_WINDOW_MS, now);
}
const conflictMsg = (name) => `The name "${name}" is already in use in this game. Pick another name.`;

// Refresh lastSeen for an existing user. Returns true if something changed (needs saving).
function touch(project, name, clientId, force = false) {
  const u = own(project.users, name);
  if (!u) return false;
  let changed = false;
  if (clientId && !u.clientId) { u.clientId = clientId; changed = true; }
  const now = Date.now();
  if (force || !u.lastSeen || now - Date.parse(u.lastSeen) >= TOUCH_WRITE_MS) {
    u.lastSeen = new Date(now).toISOString();
    changed = true;
  }
  return changed;
}

function currentTask(project) {
  const id = project.session?.currentTaskId;
  return project.tasks.find(t => t.id === id) || null;
}

function bumpVersion(project) {
  project.session.version = (project.session.version || 0) + 1;
}

const firstUnestimated = (project, excludeId) =>
  project.tasks.find(t => t.status !== "done" && t.effort == null && t.id !== excludeId) || null;
const tasksLeft = (project) => project.tasks.filter(t => t.status !== "done" && t.effort == null).length;

function nearestCard(value) {
  return fib.reduce((best, card) =>
    Math.abs(card - value) < Math.abs(best - value)
      ? card
      : best
  );
}

// API-10: everything the results screen needs (only ever sent after reveal - see roomState)
function voteResults(task) {
  const votes = task.votes || {};
  const values = Object.values(votes);
  const counts = {};

  for (const card of fib) {
    counts[card] = 0;
  }

  for (const value of values) {
    counts[value] = (counts[value] || 0) + 1;
  }

  const average = values.length
    ? Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 100) / 100
    : null;
  const top = values.length ? Math.max(...Object.values(counts)) : 0;

  return {
    average,
    distribution: counts,
    voteCount: values.length,
    agreement: values.length ? Math.round((top / values.length) * 100) / 100 : null, // share of votes on the most popular card
    suggested: average === null ? null : nearestCard(average),                      // Q2: prefill for the host
  };
}

function resetToIdle(project) {
  const s = project.session;
  const t = currentTask(project);
  if (t) { t.votes = {}; t.revealed = false; }
  s.status = "idle";
  s.currentTaskId = null;
  s.queuedTaskId = null;
  s.startedAt = null;
  s.round = 1;
  s.coffee = null;
  s.emptySince = null;
  bumpVersion(project);
}

// Move to the next un-estimated task, or finish the game when none is left.
function advance(project, excludeId) {
  const s = project.session;
  const next = firstUnestimated(project, excludeId);
  s.round = 1;
  if (next) {
    s.currentTaskId = next.id;
    next.votes = {};
    next.revealed = false;
    s.status = "playing";
  } else {
    s.currentTaskId = null;
    s.status = "finished";
  }
}

// RT-3 / Q3: reveal automatically once every active participant has voted (if the project has it on)
function maybeAutoReveal(project) {
  const s = project.session;
  const t = currentTask(project);
  if (s.status !== "playing" || !t || t.revealed || !project.settings.autoReveal) return false;
  const actives = activeParticipants(project);
  if (!actives.length) return false;
  if (!actives.every(([name]) => own(t.votes, name) !== undefined)) return false;
  t.revealed = true;
  return true;
}

function maybeCloseCoffee(project) {
  const c = project.session.coffee;
  if (!c || c.closed) return false;
  const actives = activeParticipants(project);
  if (!actives.length || !actives.every(([name]) => own(c.votes, name) !== undefined)) return false;
  c.closed = true;
  return true;
}

// Brings derived state up to date. Cheap; called on every room request. Returns true if the project must be saved.
function reconcile(project) {
  const s = project.session;
  const now = Date.now();
  let changed = false;
  const actives = activeParticipants(project);

  // LOBBY-9: nobody around for a while -> idle (also clears a stale "playing" after a server restart)
  if (actives.length === 0) {
    if (s.status !== "idle") {
      if (!s.emptySince) { s.emptySince = now; changed = true; }
      else if (now - s.emptySince >= EMPTY_RESET_MS) { resetToIdle(project); changed = true; }
    } else if (s.emptySince) { s.emptySince = null; changed = true; }
  } else if (s.emptySince) { s.emptySince = null; changed = true; }

  // the task being voted on was deleted: move on
  if (s.status === "playing" && !currentTask(project)) { advance(project); bumpVersion(project); changed = true; }
  if (s.queuedTaskId && !project.tasks.some(t => t.id === s.queuedTaskId && t.status !== "done")) {
    s.queuedTaskId = null; changed = true;
  }

  // RT-1: version moves when people come and go (so host changes reach every client)
  const host = actives.length ? actives[0][0] : null;
  const sig = actives.map(([n]) => n).join("\u0001") + "|" + host;
  if (sig !== s.sig) { s.sig = sig; bumpVersion(project); changed = true; }

  if (maybeCloseCoffee(project)) { bumpVersion(project); changed = true; }
  if (maybeAutoReveal(project)) { bumpVersion(project); changed = true; }
  return changed;
}

function coffeeState(project, me, actives) {
  const c = project.session.coffee;
  if (!c) return null;
  const names = Object.keys(c.votes);
  const out = {
    id: c.id,
    openedBy: c.openedBy,
    closed: !!c.closed,
    voted: actives.filter(([n]) => own(c.votes, n) !== undefined).length,
    total: actives.length,
    myVote: own(c.votes, me) ?? null,
  };
  if (c.closed) {
    const yes = names.filter(n => c.votes[n]).length;
    const no = names.length - yes;
    const yesPct = names.length ? Math.round((yes / names.length) * 100) : 0;
    Object.assign(out, { yes, no, votes: names.length, yesPct, noPct: names.length ? 100 - yesPct : 0,
      majority: yes > no ? "yes" : no > yes ? "no" : "tie" });
  }
  return out;
}

// GET /api/room payload. RT-3: other players' cards are NEVER included before `revealed`.
function roomState(project, me) {
  const s = project.session;
  const actives = activeParticipants(project);
  const host = actives.length ? actives[0][0] : null;
  const task = currentTask(project);
  const votes = task ? task.votes : {};
  const participants = actives.map(([name, player]) => ({
    avatar: player.avatar || "👨🏻",
    name, isHost: name === host, isYou: name === me, voted: own(votes, name) !== undefined,
  }));
  const revealed = !!(task && task.revealed);
  const state = {
    version: s.version,
    status: s.status,
    round: s.round,
    project: project.name,
    host,
    settings: project.settings,
    cards: fib,
    me: {
      name: me, joined: !!me && actives.some(([n]) => n === me), isHost: !!me && me === host,
      vote: task && me ? (own(votes, me) ?? null) : null,
    },
    participants,
    currentTask: task
      ? { id: task.id, task: task.task, note: task.note, userStories: task.userStories, tags: task.tags, effort: task.effort, assignee: task.assignee }
      : null,
    revealed,
    votedCount: participants.filter(p => p.voted).length,
    tasksLeft: tasksLeft(project),
    queuedTaskId: s.queuedTaskId,
    coffee: coffeeState(project, me, actives),
  };
  if (revealed) Object.assign(state, voteResults(task), { votes: { ...task.votes } });
  return state;
}

// Launching the app (/) lands on the home page
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.use(express.static(path.join(__dirname, "public"))); // absolute path: works from any cwd

// ---- API-11: game passwords + access tokens / invite codes ----
// A game may have a password (chosen on Create Game). Logging in with it - or with the invite code
// from an invite link - returns an access token that every later request sends as x-token.
// The token is an HMAC of the project + its password hash, so it needs no storage, survives restarts,
// and stops working if the password is changed. Games without a password need no token (as before).
const MAX_PASSWORD_LEN = 100;
function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  return { salt, hash: crypto.scryptSync(String(password), salt, 32).toString("hex") };
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? "")), y = Buffer.from(String(b ?? ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function checkPassword(project, password) {
  if (!project.auth) return true;
  if (typeof password !== "string" || !password) return false;
  return safeEqual(hashPassword(password, project.auth.salt).hash, project.auth.hash);
}
function accessToken(data, key, project) {
  if (!project.auth) return null;
  return crypto.createHmac("sha256", data.secret).update("pp1:" + key + ":" + project.auth.hash).digest("hex").slice(0, 32);
}

// "Auth": the project name (plus its access token if the game has a password) is the gate.
// Client sends x-project, x-user, x-client and x-token headers. sendBeacon can't set headers and EventSource
// can't either, so the same four may come in the JSON body or the query string as project/user/client/token.
// Identity inside a game = display name + per-tab client id: a name is bound to the tab that is using it,
// and room actions must send that tab's id, so nobody can act as (or as the host for) somebody else's tab.
function param(req, header, name) {
  const body = req.body || {};
  return req.get(header) || body[name] || (req.query ? req.query[name] : undefined) || "";
}
function requireProject(req, res, next) {
  const key = db.keyOf(String(param(req, "x-project", "project")));
  const data = db.read();
  if (!key || !own(data.projects, key)) return res.status(401).json({ error: "Unknown project" });
  const project = ensureProject(data.projects[key]);
  if (project.auth && !safeEqual(param(req, "x-token", "token"), accessToken(data, key, project))) {
    return res.status(401).json({ error: "This game is password protected - sign in again", code: "AUTH" });
  }
  req.projectKey = key;
  req.user = String(param(req, "x-user", "user")).trim();
  req.clientId = String(param(req, "x-client", "client")).trim();
  req.data = data;
  req.project = project;
  next();
}

// Needs a usable display name.
function requireUser(req, res, next) {
  if (!validUser(req.user)) return res.status(401).json({ error: "User name required" });
  next();
}

// Host-only middleware: always calculated from active participants and join order.
function requireHost(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "User name required" });
  }
  // API-11: the name must be the host AND the request must come from the tab that holds that name
  const u = own(req.project.users, req.user);
  if (hostOf(req.project) !== req.user || !req.clientId || (u && u.clientId && u.clientId !== req.clientId)) {
    return res.status(403).json({ error: "Host permission required" });
  }
  next();
}

// Room middleware: heartbeat (room polls count as presence) + name-collision check, then reconcile.
function heartbeat(req, res, next) {
  req.dirty = false;
  if (validUser(req.user)) {
    // API-11: acting in the room as somebody needs the tab id; without it the name check below could be skipped
    if (!req.clientId) return res.status(400).json({ error: "Missing client id (x-client header)" });
    if (nameConflict(req.project, req.user, req.clientId)) return res.status(409).json({ error: conflictMsg(req.user) });
    if (touch(req.project, req.user, req.clientId)) req.dirty = true;
  }
  next();
}
function reconcileMw(req, res, next) {
  if (reconcile(req.project)) req.dirty = true;
  next();
}
const roomMw = [requireProject, heartbeat, reconcileMw];
const save = (req) => db.write(req.data);
// Mutating handlers call this: bump the version so every polling client refreshes, then save.
function commit(req) {
  bumpVersion(req.project);
  reconcile(req.project); // e.g. auto-reveal / coffee close right after the change
  save(req);
  notifyStreams(req.projectKey, req.data);   // RT-2: push the change to open event streams right away
}

// ---- API configuration ----
// API-9: one source for the card list (the pages read it from here)
app.get("/api/config", (req, res) => {
  res.json({ cards: fib, settings: db.DEFAULT_SETTINGS });
});

// ---- Login / project creation ----
// Login: project name only (case-insensitive). User name is just a display label (LOBBY-10: required, and unique per tab).
// API-11: a password-protected game also needs { password } or the invite code { code }; the answer carries
// the access token (send it as x-token from then on). Open games return token: null.
app.post("/api/login", (req, res) => {
  const key = db.keyOf(String(req.body.project || ""));
  const data = db.read();
  if (!key || !own(data.projects, key)) return res.status(404).json({ error: "Project not found" });
  const project = ensureProject(data.projects[key]);
  const token = accessToken(data, key, project);
  if (project.auth) {
    const { password, code } = req.body;
    const viaCode = typeof code === "string" && code && safeEqual(code, token);
    if (!viaCode && !checkPassword(project, password)) {
      const error = password || code ? "Wrong password or invite code" : "This game needs a password";
      return res.status(401).json({ error, code: "PASSWORD" });
    }
  }
  const user = String(req.body.user || "").trim();
  if (!validUser(user)) return res.status(400).json({ error: "Please enter your name" });
  if (nameConflict(project, user, String(req.body.client || "").trim())) {
    return res.status(409).json({ error: conflictMsg(user) });
  }
  res.json({ project: project.name, user, settings: project.settings, token, hasPassword: !!project.auth });
});

app.post("/api/projects", (req, res) => {
  const name = String(req.body.name || "").trim();
  const key = db.keyOf(name);
  if (!key) return res.status(400).json({ error: "Name required" });
  if (key === "__proto__" || name.length > 80) return res.status(400).json({ error: "Pick a different game name" });
  const data = db.read();
  if (own(data.projects, key)) return res.status(409).json({ error: "Project already exists" });
  // API-11: optional password (empty / missing = open game, like before)
  const password = req.body.password == null ? "" : String(req.body.password);
  if (password.length > MAX_PASSWORD_LEN) return res.status(400).json({ error: `Password is too long (max ${MAX_PASSWORD_LEN})` });
  // Q6: the three Create Game toggles (anything not a boolean falls back to the default)
  const settings = req.body.settings && typeof req.body.settings === "object" ? req.body.settings : {};
  const project = db.backfill({ name, note: "", tasks: [], settings, auth: password ? hashPassword(password) : null });
  data.projects[key] = project;
  db.write(data);
  res.status(201).json({ project: name, settings: project.settings, token: accessToken(data, key, project), hasPassword: !!project.auth });
});

// PUT /api/project/password {password} (host, or anyone when nobody is in the room) -> set, change or ("") remove
// the game password. Old tokens and invite codes stop working; the caller gets the new token back.
app.put("/api/project/password", requireProject, (req, res) => {
  const p = req.project;
  const host = hostOf(p);
  const isHostTab = host === req.user && !!req.clientId && own(p.users, host).clientId === req.clientId;
  if (host && !isHostTab) return res.status(403).json({ error: "Only the host can change the password" });
  const password = req.body.password == null ? "" : String(req.body.password);
  if (password.length > MAX_PASSWORD_LEN) return res.status(400).json({ error: `Password is too long (max ${MAX_PASSWORD_LEN})` });
  p.auth = password ? hashPassword(password) : null;
  save(req);
  res.json({ ok: true, hasPassword: !!p.auth, token: accessToken(req.data, req.projectKey, p) });
});

// ---- Group board ----
// Returns the project, who is online (and who was here before but is offline now), and tasks with votes
// hidden until revealed.
// Optional server-side filters (the board can also filter client-side):
//   ?filter=all|unassigned|assigned|mine   (mine = assigned to x-user)
//   ?tag=<tag>                             (tasks carrying that tag, case-insensitive)
//   ?status=todo|done
// `taskCount` is always the unfiltered total; `allTags` lists every tag used in the project (for the filter menu).
const TASK_FILTERS = {
  all: () => true,
  unassigned: (t) => !t.assignee,
  assigned: (t) => !!t.assignee,
  mine: (t, user) => !!user && t.assignee === user,
};
app.get("/api/project", requireProject, (req, res) => {
  const project = req.project;
  const now = Date.now();
  if (reconcile(project)) save(req);

  const filter = String(req.query.filter || "all");
  if (!own(TASK_FILTERS, filter)) return res.status(400).json({ error: `filter must be one of ${Object.keys(TASK_FILTERS).join(", ")}` });
  const status = req.query.status ? String(req.query.status) : null;
  if (status && status !== "todo" && status !== "done") return res.status(400).json({ error: 'status must be "todo" or "done"' });
  const tag = req.query.tag ? db.normalizeTags([String(req.query.tag)])[0] || null : null;

  const online = Object.entries(project.users || {})
    .filter(([, u]) => isFresh(u, ONLINE_WINDOW_MS, now))
    .map(([name]) => name);
  if (req.user && !online.includes(req.user)) online.push(req.user);
  // Decision for the old "show offline users greyed out?" TODO: yes - everyone who has been at the board
  // (has a lastSeen) but isn't online right now, most recently seen first, so the team knows who's around.
  const offline = Object.entries(project.users || {})
    .filter(([name, u]) => u.lastSeen && Date.parse(u.lastSeen) > 0 && !online.includes(name))
    .sort((a, b) => Date.parse(b[1].lastSeen) - Date.parse(a[1].lastSeen))
    .map(([name]) => name);

  const allTags = [...new Set(project.tasks.flatMap((t) => t.tags))].sort();
  const picked = project.tasks.filter((t) =>
    TASK_FILTERS[filter](t, req.user) && (!tag || t.tags.includes(tag)) && (!status || t.status === status));

  const tasks = picked.map(({ votes = {}, revealed = false, ...t }) => ({
    ...t,
    revealed,
    votedBy: Object.keys(votes),
    myVote: own(votes, req.user) ?? null,
    ...(revealed ? { votes } : {}),
  }));

  // never leak per-tab client ids
  const users = {};
  for (const [name, u] of Object.entries(project.users)) {
  users[name] = {
    lastSeen: u.lastSeen,
    avatar: u.avatar || "👨🏻"
  };
}

  // API-2: session summary so the board buttons can say "Join vote" vs "Revote"
  const actives = activeParticipants(project);
  const host = actives.length ? actives[0][0] : null;
  const s = project.session;
  const session = {
    status: s.status, host, currentTaskId: s.currentTaskId, queuedTaskId: s.queuedTaskId, round: s.round, startedAt: s.startedAt, version: s.version,
    participants: actives.map(([n]) => n),
    joined: !!req.user && actives.some(([n]) => n === req.user),
    isHost: !!req.user && req.user === host,
  };
  res.json({
    name: project.name, note: project.note, settings: project.settings, users, tasks, online, offline, session,
    taskCount: project.tasks.length, allTags, hasPassword: !!project.auth,
    inviteCode: accessToken(req.data, req.projectKey, project),   // goes into invite links (API-11); null for open games
  });
});

// VOTE-1: new tasks start un-estimated (effort null) - the estimate now comes from voting.
// The `effort` param is still accepted (tests / back-compat).
app.post("/api/tasks", requireProject, (req, res) => {
  const text = (req.body.task || "").trim();
  if (!text) return res.status(400).json({ error: "Task text required" });

  const effort = parseEffort(req.body.effort);
  if (effort === undefined) {
    return res.status(400).json({ error: `Effort must be one of ${fib.join(", ")}` });
  }

  const task = {
    id: Date.now().toString(36),
    task: text,
    note: req.body.note || "",
    assignee: null,
    effort,
    userStories: String(req.body.userStories || ""),
    tags: db.normalizeTags(req.body.tags),
    status: "todo",
    completedAt: null,
    votes: {},
    revealed: false,
    history: [],
  };
  req.project.tasks.push(task);
  bumpVersion(req.project); // lobby/game "Tasks left" counts follow along
  save(req);
  notifyStreams(req.projectKey, req.data);
  res.status(201).json(task);
});

app.patch("/api/tasks/:id", requireProject, (req, res) => {
  const task = req.project.tasks.find(t => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: "Task not found" });

  for (const f of ["task", "note", "assignee"]) if (f in req.body) task[f] = req.body[f];
  if ("userStories" in req.body) task.userStories = String(req.body.userStories);
  if ("tags" in req.body) task.tags = db.normalizeTags(req.body.tags);   // replaces the whole list

  if ("effort" in req.body) {
    const effort = parseEffort(req.body.effort);
    if (effort === undefined) {
      return res.status(400).json({ error: `Effort must be one of ${fib.join(", ")}` });
    }
    task.effort = effort;
  }

  if ("status" in req.body) {
    if (req.body.status === "done") {
      if (task.status !== "done") {
        task.status = "done";
        task.completedAt = new Date().toISOString();
      }
    } else if (req.body.status === "todo") {
      task.status = "todo";
      task.completedAt = null;
    } else {
      return res.status(400).json({ error: 'Status must be "todo" or "done"' });
    }
  }

  if (!String(task.task).trim()) return res.status(400).json({ error: "Task text required" });
  if (task.status === "done" && !task.assignee) {
    return res.status(400).json({ error: "Assign the task before marking it done" });
  }

  bumpVersion(req.project);
  reconcile(req.project);
  save(req);
  notifyStreams(req.projectKey, req.data);
  res.json(task);
});

// ---- Room: waiting room, host, start ----
// POST /api/room/join -> enter the waiting room. Registers join order; first in becomes host. Idempotent (refresh-safe).
app.post("/api/room/join", roomMw, requireUser, (req, res) => {
  const p = req.project;
  const s = p.session;
  const now = Date.now();
  const iso = new Date(now).toISOString();

  let u = own(p.users, req.user);
  const stays = !!u && keepsPlace(u, now);
  if (!stays) {
    // Q6: "allow late joiners" off -> nobody new once a game is under way
    const someoneHere = activeParticipants(p).length > 0;
    if (!p.settings.lateJoiners && s.status === "playing" && someoneHere) {
      return res.status(403).json({ error: "This game has already started and doesn't allow late joiners" });
    }
  }
  if (!u) u = p.users[req.user] = { lastSeen: iso, joinSeq: 0, joinedAt: null, leftAt: null };
  if (!stays) {
    u.joinSeq = ++p.joinCounter;
    u.joinedAt = iso;
  }
  u.leftAt = null;
  u.lastSeen = iso;
  const allowedAvatars = [
  "👨🏻", "👩🏽", "👨🏿‍🦱", "👩🏼‍🦰",
  "👨🏽‍🦰", "👩🏻‍🦱", "🧑🏽‍💻", "👩🏿‍🦱"
];

if (allowedAvatars.includes(req.body?.avatar)) {
  u.avatar = req.body.avatar;
}

u.avatar = u.avatar || "👨🏻";
  if (req.clientId) u.clientId = req.clientId;
  if (s.status === "idle") { s.status = "lobby"; s.emptySince = null; }

  commit(req);
  res.json({ isHost: hostOf(p) === req.user, status: s.status, version: s.version, joinSeq: u.joinSeq });
});

// POST /api/room/leave -> LOBBY-8: sent with sendBeacon on pagehide (identity comes in the JSON body).
// { offline: true } also frees the name / drops them from the board's online list (tab closed or reloaded).
app.post("/api/room/leave", requireProject, reconcileMw, (req, res) => {
  const u = own(req.project.users, req.user);
  const sameTab = u && !(u.clientId && req.clientId && u.clientId !== req.clientId);
  if (sameTab) {
    u.leftAt = new Date().toISOString();
    // tab closed: just outside the online window -> name freed and off the online list at once,
    // but still a real "last seen", so the board can show them greyed out as offline
    if (req.body && req.body.offline) u.lastSeen = new Date(Date.now() - ONLINE_WINDOW_MS).toISOString();
    commit(req);
  } else if (req.dirty) save(req);
  res.json({ ok: true });
});

// POST /api/room/queue {taskId} -> VOTE-4: "Join vote"/"Revote" on a task when no vote is running (idle, lobby or finished):
// that task goes first when the host starts.
app.post("/api/room/queue", roomMw, requireUser, (req, res) => {
  const t = req.project.tasks.find(x => x.id === req.body.taskId);
  if (!t) return res.status(404).json({ error: "Task not found" });
  if (t.status === "done") return res.status(400).json({ error: "Reopen the task before voting on it" });
  const s = req.project.session;
  if (s.status === "playing") return res.status(409).json({ error: "A game is already running" });
  // a finished game is over: queuing a (re)vote reopens the waiting room with that task first in line
  if (s.status === "finished") { s.status = "lobby"; s.currentTaskId = null; s.round = 1; s.coffee = null; }
  s.queuedTaskId = t.id;
  commit(req);
  res.json({ ok: true, queuedTaskId: t.id });
});

// POST /api/room/start (host) -> lobby -> playing, on the queued task or the first un-estimated one.
app.post("/api/room/start", roomMw, requireHost, (req, res) => {
  const p = req.project;
  const s = p.session;
  if (s.status === "playing") return res.status(409).json({ error: "The game is already running" });

  let task = null;
  const wanted = req.body.taskId || s.queuedTaskId;
  if (wanted) {
    task = p.tasks.find(t => t.id === wanted && t.status !== "done") || null;
    if (!task && req.body.taskId) return res.status(404).json({ error: "Task not found (or already done)" });
  }
  task = task || firstUnestimated(p);
  if (!task) return res.status(400).json({ error: "First create tasks - there is nothing to estimate yet", code: "NO_TASKS" });

  const prev = currentTask(p);
  if (prev && prev.id !== task.id) { prev.votes = {}; prev.revealed = false; }
  task.votes = {};
  task.revealed = false;
  s.status = "playing";
  s.currentTaskId = task.id;
  s.queuedTaskId = null;
  s.round = 1;
  s.startedAt = new Date().toISOString();
  s.coffee = null;
  commit(req);
  res.json({ ok: true, status: s.status, currentTaskId: task.id });
});

// POST /api/room/end (host) -> LOBBY-11: back to the waiting room.
app.post("/api/room/end", roomMw, requireHost, (req, res) => {
  const p = req.project;
  const s = p.session;
  const t = currentTask(p);
  if (t) { t.votes = {}; t.revealed = false; }
  s.status = "lobby";
  s.currentTaskId = null;
  s.queuedTaskId = null;
  s.round = 1;
  s.coffee = null;
  commit(req);
  res.json({ ok: true, status: s.status });
});

// GET /api/room?since=<version> -> RT-1: whole room state, or { unchanged: true } if nothing happened since.
// Room pages poll this ~1/s and it doubles as their heartbeat.
app.get("/api/room", roomMw, (req, res) => {
  if (req.dirty) save(req);
  const since = Number(req.query.since);
  if (since === req.project.session.version) return res.json({ unchanged: true, version: since });
  res.json(roomState(req.project, req.user));
});

// ---- Voting ----
// POST /api/tasks/:id/vote {card} -> API-3: participants only, valid card, 409 once revealed. Last write wins until reveal.
app.post("/api/tasks/:id/vote", roomMw, requireUser, (req, res) => {
  const p = req.project;
  const s = p.session;
  const task = p.tasks.find(t => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: "Task not found" });
  if (!activeParticipants(p).some(([n]) => n === req.user)) {
    return res.status(403).json({ error: "Join the game before voting" });
  }
  const raw = req.body.card;
  const card = raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
  if (!fib.includes(card)) return res.status(400).json({ error: `Card must be one of ${fib.join(", ")}` });
  if (s.status !== "playing" || s.currentTaskId !== task.id) {
    return res.status(409).json({ error: "This task isn't being voted on right now" });
  }
  if (task.revealed) return res.status(409).json({ error: "Cards are already revealed - wait for a revote" });

  task.votes[req.user] = card;
  commit(req);
  res.json({ ok: true, myVote: card, revealed: !!task.revealed });
});

// Shared guard for the host actions below
function needPlaying(req, res) {
  if (req.project.session.status !== "playing" || !currentTask(req.project)) {
    res.status(409).json({ error: "No game is running" });
    return null;
  }
  return currentTask(req.project);
}

// POST /api/room/reveal (host) -> API-4 (the host can force it even with auto-reveal off)
app.post("/api/room/reveal", roomMw, requireHost, (req, res) => {
  const task = needPlaying(req, res); if (!task) return;
  if (task.revealed) return res.json({ ok: true });
  if (!Object.keys(task.votes).length) return res.status(400).json({ error: "Nobody has voted yet" });
  task.revealed = true;
  commit(req);
  res.json({ ok: true });
});

// POST /api/room/revote (host) -> API-5: clear votes, round++ (the old round is archived in task.history if it was revealed)
app.post("/api/room/revote", roomMw, requireHost, (req, res) => {
  const task = needPlaying(req, res); if (!task) return;
  const s = req.project.session;
  if (task.revealed) {
    const r = voteResults(task);
    task.history.push({ round: s.round, votes: { ...task.votes }, average: r.average, agreedEffort: null });
  }
  task.votes = {};
  task.revealed = false;
  s.round += 1;
  commit(req);
  res.json({ ok: true, round: s.round });
});

// POST /api/room/accept {value?} (host) -> API-6: the agreed estimate -> task.effort, then on to the next task.
// Default value = the card nearest the average (Q2).
app.post("/api/room/accept", roomMw, requireHost, (req, res) => {
  const task = needPlaying(req, res); if (!task) return;
  const s = req.project.session;
  if (!task.revealed) return res.status(409).json({ error: "Reveal the cards first" });

  const results = voteResults(task);
  const raw = req.body.value;
  const value = raw === undefined || raw === null || raw === "" ? results.suggested : Number(raw);
  if (!fib.includes(value)) return res.status(400).json({ error: `Value must be one of ${fib.join(", ")}` });

  task.history.push({ round: s.round, votes: { ...task.votes }, average: results.average, agreedEffort: value });
  task.effort = value;
  task.votes = {};
  task.revealed = false;
  advance(req.project, task.id);
  commit(req);
  res.json({ ok: true, effort: value, status: s.status, currentTaskId: s.currentTaskId });
});

// POST /api/room/select {taskId} (host) -> VOTE-4: while a game is running (or finished), put a task back up for a (re)vote
app.post("/api/room/select", roomMw, requireHost, (req, res) => {
  const p = req.project;
  const s = p.session;
  if (s.status !== "playing" && s.status !== "finished") return res.status(409).json({ error: "No game is running" });
  const t = p.tasks.find(x => x.id === req.body.taskId);
  if (!t) return res.status(404).json({ error: "Task not found" });
  if (t.status === "done") return res.status(400).json({ error: "Reopen the task before voting on it" });
  const prev = currentTask(p);
  if (prev && prev.id !== t.id) { prev.votes = {}; prev.revealed = false; }
  t.votes = {};
  t.revealed = false;
  s.currentTaskId = t.id;
  s.status = "playing";
  s.round = 1;
  commit(req);
  res.json({ ok: true, currentTaskId: t.id });
});

// ---- Coffee break poll (API-8) ----
function needCoffee(req, res) {
  if (!req.project.settings.coffee) { res.status(403).json({ error: "Coffee breaks are turned off for this game" }); return false; }
  if (!activeParticipants(req.project).some(([n]) => n === req.user)) {
    res.status(403).json({ error: "Join the game first" }); return false;
  }
  return true;
}
// POST /api/room/coffee -> any participant opens a yes/no poll
app.post("/api/room/coffee", roomMw, requireUser, (req, res) => {
  if (!needCoffee(req, res)) return;
  const s = req.project.session;
  if (s.coffee && !s.coffee.closed) return res.status(409).json({ error: "A coffee break vote is already open" });
  s.coffee = { id: (s.coffee?.id || 0) + 1, openedBy: req.user, votes: {}, closed: false };
  commit(req);
  res.json({ ok: true });
});
// POST /api/room/coffee/vote {yes} -> one vote each, changeable until everyone has voted
app.post("/api/room/coffee/vote", roomMw, requireUser, (req, res) => {
  if (!needCoffee(req, res)) return;
  const c = req.project.session.coffee;
  if (!c || c.closed) return res.status(409).json({ error: "There is no open coffee break vote" });
  if (typeof req.body.yes !== "boolean") return res.status(400).json({ error: "yes must be true or false" });
  c.votes[req.user] = req.body.yes;
  commit(req);
  res.json({ ok: true });
});
// POST /api/room/coffee/close (host) -> cancel an open poll / clear the results for everyone
app.post("/api/room/coffee/close", roomMw, requireHost, (req, res) => {
  req.project.session.coffee = null;
  commit(req);
  res.json({ ok: true });
});

// delete function
app.delete("/api/tasks/:id", requireProject, (req, res) => {
  const tasks = req.project.tasks;
  const i = tasks.findIndex(t => t.id === req.params.id);
  if (i == -1) return res.status(404).json({ error: "Task not found" });

  const [removed] = tasks.splice(i, 1);

  // If the deleted task is being voted on, end the current round: everyone goes back to the waiting room.
  const s = req.project.session;
  if (s.currentTaskId === removed.id) {
    s.currentTaskId = null;
    s.status = "lobby";
    s.round = 1;
    s.coffee = null;
  }
  if (s.queuedTaskId === removed.id) s.queuedTaskId = null;

  bumpVersion(req.project);
  reconcile(req.project);
  save(req);
  notifyStreams(req.projectKey, req.data);
  res.json({ ok: true, id: removed.id });
});

// ---- Presence: who is at the board ----
// POST /api/presence  -> set project.users[req.user].lastSeen = now (client calls this every ~10s)
app.post("/api/presence", requireProject, (req, res) => {
  if (!validUser(req.user)) {
    return res.status(400).json({ error: "User name required" });
  }
  if (nameConflict(req.project, req.user, req.clientId)) return res.status(409).json({ error: conflictMsg(req.user) });
  const data = req.data;
  const project = req.project;
  const lastSeen = new Date().toISOString();
  project.users[req.user] = { joinSeq: 0, joinedAt: null, leftAt: null, ...project.users[req.user], lastSeen };
  if (req.clientId) project.users[req.user].clientId = req.clientId;
  db.write(data);
  res.json({ ok: true, lastSeen });
});

// (Offline users: GET /api/project returns them in `offline`; the board shows them greyed out.)

// ---- RT-2: Server-Sent Events ----
// GET /api/events?project=&user=&client=&token=  (EventSource can't send headers, so identity is in the query)
// Streams the same payload as GET /api/room as `data:` messages, but only when the room's version changes.
// An open stream counts as being in the room (it is the heartbeat), exactly like polling /api/room does.
// Events: (default) room state · `fail` {status, error} then the stream closes (e.g. the name was taken).
// Browsers without EventSource (or behind a proxy that buffers streams) fall back to polling - see public/api.js.
const STREAM_TICK_MS = 1000;
const STREAM_PING_MS = 15 * 1000;
const streams = new Set();

function sendState(conn, project) {
  if (project.session.version === conn.version) return;
  conn.version = project.session.version;
  conn.res.write(`data: ${JSON.stringify(roomState(project, conn.user))}\n\n`);
}
function failStream(conn, status, error) {
  conn.res.write(`event: fail\ndata: ${JSON.stringify({ status, error })}\n\n`);
  conn.res.end();
  streams.delete(conn);
}
// After a change made through the API: push it to every stream of that project right away.
function notifyStreams(key, data) {
  for (const conn of streams) {
    if (conn.key !== key) continue;
    const project = own(data.projects, key);
    if (project) sendState(conn, project);
  }
}
// Once a second: heartbeat for every open stream, reconcile (host succession, empty-room reset, auto-reveal),
// then push whatever changed. One read + at most one write for all streams together (RT-4: no await in between).
function streamTick() {
  if (!streams.size) return;
  const data = db.read();
  let dirty = false;
  const now = Date.now();
  const touched = new Set();
  for (const conn of [...streams]) {
    const project = own(data.projects, conn.key);
    if (!project || (project.auth && !safeEqual(conn.token, accessToken(data, conn.key, project)))) {
      failStream(conn, 401, "This game is no longer available - sign in again");
      continue;
    }
    if (validUser(conn.user)) {
      if (nameConflict(project, conn.user, conn.clientId, now)) { failStream(conn, 409, conflictMsg(conn.user)); continue; }
      if (touch(project, conn.user, conn.clientId)) dirty = true;
    }
    if (!touched.has(conn.key)) { touched.add(conn.key); if (reconcile(project)) dirty = true; }
  }
  if (dirty) db.write(data);
  for (const conn of streams) {
    const project = own(data.projects, conn.key);
    if (project) sendState(conn, project);
    if (now - conn.pingedAt >= STREAM_PING_MS) { conn.res.write(": ping\n\n"); conn.pingedAt = now; }   // keeps proxies from closing it
  }
}
setInterval(streamTick, STREAM_TICK_MS).unref();

app.get("/api/events", roomMw, (req, res) => {
  if (req.dirty) save(req);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write("retry: 2000\n\n");
  const conn = {
    key: req.projectKey, user: req.user, clientId: req.clientId, token: String(param(req, "x-token", "token")),
    res, version: -1, pingedAt: Date.now(),
  };
  streams.add(conn);
  sendState(conn, req.project);
  req.on("close", () => streams.delete(conn));
});

// ---- Effort summary ----
// GET /api/project/effort -> [{ user, totalEffort, taskCount, doneEffort }] summed over tasks by assignee
//       (skip tasks with effort === null; include an "Unassigned" row); client can also compute this itself from /api/project
app.get("/api/project/effort", requireProject, (req, res) => {
  const tasks = req.project.tasks;
  const rows = {};   // key: assignee name or "Unassigned"

  for (const t of tasks) {
    if (t.effort == null) continue;                    // skip null/undefined effort
    const user = t.assignee || "Unassigned";
    const row = (rows[user] ??= { user, totalEffort: 0, taskCount: 0, doneEffort: 0 });
    row.totalEffort += t.effort;
    row.taskCount += 1;
    if (t.status === "done") row.doneEffort += t.effort;
  }

  const list = Object.values(rows).sort((a, b) =>
    a.user === "Unassigned" ? 1 : b.user === "Unassigned" ? -1 : a.user.localeCompare(b.user));
  res.json(list);
});

// ---- Completed tasks ----
// GET /api/project/completed -> tasks with status "done", newest completedAt first (or just filter client-side)
app.get("/api/project/completed", requireProject, (req, res) => {
  const tasks = req.project.tasks
    .filter(t => t.status === "done")
    .sort((a, b) => new Date(b.completedAt) - new Date(a.completedAt)); // newest first
  res.json(tasks);
});

// ---- Group notes ----
app.put("/api/project/note", requireProject, (req, res) => {
  req.project.note = req.body.note || "";
  save(req);
  res.json({ ok: true });
});


const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, "public");
app.listen(PORT, () => {
  console.log(`Serving ${PUBLIC}`);
  console.log(require("fs").existsSync(path.join(PUBLIC, "index.html")) ? "index.html found" : "WARNING: index.html NOT found in public/");
  console.log(`http://localhost:${PORT}`);
}).on("error", (e) => {
  if (e.code === "EADDRINUSE") console.error(`Port ${PORT} is already in use (an old server may still be running). Stop it or run: PORT=3001 npm start`);
  else throw e;
});
