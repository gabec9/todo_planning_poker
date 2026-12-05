// Planning Poker - server. Run: npm install && npm start
// Room = project: every project has one poker room (project.session) with a waiting room (lobby),
// a game (playing) and an end screen (finished). Host = earliest-joined active participant, derived per request.
// NOTE (RT-4): handlers are synchronous read-modify-write of one JSON file - never put an `await`
// between db.read() and db.write() in a handler or two requests could interleave.
const express = require("express");
const path = require("path");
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
  const participants = actives.map(([name]) => ({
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
      ? { id: task.id, task: task.task, note: task.note, userStories: task.userStories, effort: task.effort, assignee: task.assignee }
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

// "Auth": project name is the only gate. Client sends x-project, x-user and x-client headers
// (sendBeacon can't set headers, so the same three may come in the JSON body as project/user/client).
// TODO: replace with real sessions/cookies + passwords/invite codes later (API-11) - until then
// "host only" is advisory because anyone can claim any name.
function requireProject(req, res, next) {
  const body = req.body || {};
  const key = db.keyOf(req.get("x-project") || body.project);
  const data = db.read();
  if (!key || !data.projects[key]) return res.status(401).json({ error: "Unknown project" });
  req.projectKey = key;
  req.user = String(req.get("x-user") || body.user || "").trim();
  req.clientId = String(req.get("x-client") || body.client || "").trim();
  req.data = data;
  req.project = ensureProject(data.projects[key]);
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
  if (hostOf(req.project) !== req.user) {
    return res.status(403).json({ error: "Host permission required" });
  }
  next();
}

// Room middleware: heartbeat (room polls count as presence) + name-collision check, then reconcile.
function heartbeat(req, res, next) {
  req.dirty = false;
  if (validUser(req.user)) {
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
}

// ---- API configuration ----
// API-9: one source for the card list (the pages read it from here)
app.get("/api/config", (req, res) => {
  res.json({ cards: fib, settings: db.DEFAULT_SETTINGS });
});

// ---- Login / project creation ----
// Login: project name only (case-insensitive). User name is just a display label (LOBBY-10: required, and unique per tab).
app.post("/api/login", (req, res) => {
  const key = db.keyOf(req.body.project);
  const data = db.read();
  if (!data.projects[key]) return res.status(404).json({ error: "Project not found" });
  const user = String(req.body.user || "").trim();
  if (!validUser(user)) return res.status(400).json({ error: "Please enter your name" });
  const project = ensureProject(data.projects[key]);
  if (nameConflict(project, user, String(req.body.client || "").trim())) {
    return res.status(409).json({ error: conflictMsg(user) });
  }
  res.json({ project: project.name, user, settings: project.settings });
});

app.post("/api/projects", (req, res) => {
  const name = (req.body.name || "").trim();
  const key = db.keyOf(name);
  if (!key) return res.status(400).json({ error: "Name required" });
  const data = db.read();
  if (data.projects[key]) return res.status(409).json({ error: "Project already exists" });
  // Q6: the three Create Game toggles (anything not a boolean falls back to the default)
  const settings = req.body.settings && typeof req.body.settings === "object" ? req.body.settings : {};
  data.projects[key] = db.backfill({ name, note: "", tasks: [], settings });
  db.write(data);
  res.status(201).json({ project: name, settings: data.projects[key].settings });
});

// ---- Group board ----
// Returns the project, who is online, and tasks with votes hidden until revealed.
// Filtering assigned/unassigned happens client-side; TODO: move server-side if lists get big.
app.get("/api/project", requireProject, (req, res) => {
  const project = req.project;
  const now = Date.now();
  if (reconcile(project)) save(req);

  const online = Object.entries(project.users || {})
    .filter(([, u]) => isFresh(u, ONLINE_WINDOW_MS, now))
    .map(([name]) => name);
  if (req.user && !online.includes(req.user)) online.push(req.user);

  const tasks = project.tasks.map(({ votes = {}, revealed = false, ...t }) => ({
    ...t,
    revealed,
    votedBy: Object.keys(votes),
    myVote: own(votes, req.user) ?? null,
    ...(revealed ? { votes } : {}),
  }));

  // never leak per-tab client ids
  const users = {};
  for (const [name, u] of Object.entries(project.users)) users[name] = { lastSeen: u.lastSeen };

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
  res.json({ name: project.name, note: project.note, settings: project.settings, users, tasks, online, session });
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
    status: "todo",
    completedAt: null,
    votes: {},
    revealed: false,
    history: [],
  };
  req.project.tasks.push(task);
  bumpVersion(req.project); // lobby/game "Tasks left" counts follow along
  save(req);
  res.status(201).json(task);
});

app.patch("/api/tasks/:id", requireProject, (req, res) => {
  const task = req.project.tasks.find(t => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: "Task not found" });

  for (const f of ["task", "note", "assignee"]) if (f in req.body) task[f] = req.body[f];
  if ("userStories" in req.body) task.userStories = String(req.body.userStories);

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
    if (req.body && req.body.offline) u.lastSeen = new Date(0).toISOString();
    commit(req);
  } else if (req.dirty) save(req);
  res.json({ ok: true });
});

// POST /api/room/queue {taskId} -> VOTE-4: "Join vote"/"Revote" on a task before a game is running: that task goes first.
app.post("/api/room/queue", roomMw, requireUser, (req, res) => {
  const t = req.project.tasks.find(x => x.id === req.body.taskId);
  if (!t) return res.status(404).json({ error: "Task not found" });
  if (t.status === "done") return res.status(400).json({ error: "Reopen the task before voting on it" });
  if (req.project.session.status === "playing") return res.status(409).json({ error: "A game is already running" });
  req.project.session.queuedTaskId = t.id;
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

// TODO: decide if users who were ever seen (but offline) should still appear greyed out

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
