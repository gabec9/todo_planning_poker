// Node test for the waiting room + voting API (TEST-1..4 in /TODO.md).
// Run:  cd GroupProject && node --test tests/room-flow.test.js
// Like TodoApiTest.java it starts a throwaway copy of the server (own data.json, random port).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const path = require("node:path");

const APP = path.resolve(__dirname, "..");
let tmp, server, port;

function freePort() {
  return new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
}
async function call(method, url, { user, client, body, project = "Demo" } = {}) {
  const headers = { "Content-Type": "application/json", "x-project": project };
  if (user) headers["x-user"] = user;
  if (client) headers["x-client"] = client;
  const r = await fetch(`http://localhost:${port}${url}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
}
const seed = () => ({
  projects: {
    demo: { name: "Demo", note: "", tasks: [
      { id: "t1", task: "First", note: "n1", assignee: null, effort: null, status: "todo" },
      { id: "t2", task: "Second", note: "", assignee: null, effort: null, status: "todo" },
      { id: "t3", task: "Estimated", note: "", assignee: null, effort: 5, status: "todo" },
    ] },
    board: { name: "Board", note: "",
      users: { gone: { lastSeen: "2026-01-01T00:00:00.000Z" }, here: { lastSeen: new Date().toISOString() } },
      tasks: [
        { id: "b1", task: "Essay", assignee: "amy", effort: 3, status: "todo", tags: ["hw"] },
        { id: "b2", task: "Dishes", assignee: null, effort: null, status: "todo", tags: ["chore"] },
        { id: "b3", task: "Report", assignee: "bo", effort: 5, status: "done", completedAt: "2026-03-01T00:00:00.000Z", tags: ["work", "hw"] },
        { id: "b4", task: "Old style task without tags", assignee: null, effort: null, status: "todo" },
      ] },
    empty: { name: "Empty", note: "", tasks: [] },
    coffee: { name: "Coffee", note: "", tasks: [] },
    doomed: { name: "Doomed", note: "", tasks: [] },
    strict: { name: "Strict", note: "", settings: { lateJoiners: false, autoReveal: false, coffee: false }, tasks: [
      { id: "s1", task: "S", note: "", assignee: null, effort: null, status: "todo" } ] },
  },
});

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pp-room-"));
  for (const f of ["server.js", "db.js", "package.json"]) fs.copyFileSync(path.join(APP, f), path.join(tmp, f));
  fs.symlinkSync(path.join(APP, "node_modules"), path.join(tmp, "node_modules"));
  fs.mkdirSync(path.join(tmp, "public"));
  fs.writeFileSync(path.join(tmp, "data.json"), JSON.stringify(seed()));
  port = await freePort();
  server = spawn("node", ["server.js"], { cwd: tmp, env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try { await fetch(`http://localhost:${port}/api/config`); return; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  throw new Error("server did not start");
});
after(() => { server && server.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

const join = (user, client, project) => call("POST", "/api/room/join", { user, client, project });
const room = (user, client, project) => call("GET", "/api/room", { user, client, project });

test("TEST-1 host: first joiner is host, second isn't, host leaves -> second becomes host", async () => {
  const a = await join("ann", "A");
  const b = await join("ben", "B");
  assert.equal(a.body.isHost, true);
  assert.equal(b.body.isHost, false);
  assert.equal((await room("ben", "B")).body.host, "ann");
  await call("POST", "/api/room/leave", { user: "ann", client: "A" });
  const after = await room("ben", "B");
  assert.equal(after.body.host, "ben");
  assert.equal(after.body.me.isHost, true);
  // ann comes back within the grace period: keeps her old place (ahead of ben) -> host again
  await join("ann", "A");
  assert.equal((await room("ben", "B")).body.host, "ann");
  await call("POST", "/api/room/leave", { user: "ann", client: "A" });
  await call("POST", "/api/room/leave", { user: "ben", client: "B" });
});

test("TEST-2 start: non-host 403, no tasks 400 (NO_TASKS), host ok -> everyone sees playing", async () => {
  await join("hal", "H"); await join("gus", "G");
  assert.equal((await call("POST", "/api/room/start", { user: "gus", client: "G" })).status, 403);
  const r = await call("POST", "/api/room/start", { user: "hal", client: "H" });
  assert.equal(r.status, 200);
  assert.equal(r.body.currentTaskId, "t1");
  const st = (await room("gus", "G")).body;
  assert.equal(st.status, "playing");
  assert.equal(st.currentTask.id, "t1");
  assert.equal((await call("POST", "/api/room/start", { user: "hal", client: "H" })).status, 409);

  await join("eve", "E", "empty");
  const none = await call("POST", "/api/room/start", { user: "eve", client: "E", project: "empty" });
  assert.equal(none.status, 400);
  assert.equal(none.body.code, "NO_TASKS");
});

test("TEST-3 votes: hidden until reveal, last write wins, invalid card 400, outsiders 403, vote after reveal 409", async () => {
  // game from the previous test is still running: hal (host), gus
  assert.equal((await call("POST", "/api/tasks/t1/vote", { user: "zed", client: "Z", body: { card: 3 } })).status, 403);
  assert.equal((await call("POST", "/api/tasks/t1/vote", { user: "hal", client: "H", body: { card: 4 } })).status, 400);
  assert.equal((await call("POST", "/api/tasks/t1/vote", { user: "hal", client: "H", body: { card: 3 } })).status, 200);
  await call("POST", "/api/tasks/t1/vote", { user: "hal", client: "H", body: { card: 5 } });   // changed mind

  const g = (await room("gus", "G")).body;
  assert.equal(g.revealed, false);
  assert.equal(g.votes, undefined);                    // RT-3: nobody else's card
  assert.equal(g.average, undefined);
  assert.equal(g.me.vote, null);
  assert.equal(g.participants.find(p => p.name === "hal").voted, true);
  const proj = (await call("GET", "/api/project", { user: "gus", client: "G" })).body;
  assert.equal(proj.tasks.find(t => t.id === "t1").votes, undefined);
  assert.equal(proj.session.status, "playing");
  assert.equal(proj.session.host, "hal");

  assert.equal((await call("POST", "/api/room/reveal", { user: "gus", client: "G" })).status, 403);
  // everyone has voted -> auto-reveal (default on)
  await call("POST", "/api/tasks/t1/vote", { user: "gus", client: "G", body: { card: 8 } });
  const rev = (await room("gus", "G")).body;
  assert.equal(rev.revealed, true);
  assert.deepEqual(rev.votes, { hal: 5, gus: 8 });
  assert.equal(rev.average, 6.5);
  assert.equal(rev.distribution["5"], 1);
  assert.equal(rev.agreement, 0.5);
  assert.equal(rev.suggested, 5);                      // 6.5 is equally close to 5 and 8 -> lower card
  assert.equal((await call("POST", "/api/tasks/t1/vote", { user: "gus", client: "G", body: { card: 1 } })).status, 409);
});

test("TEST-4 revote clears votes + round++, accept writes a Fibonacci effort and advances, finishing at the end", async () => {
  const hal = { user: "hal", client: "H" };
  const rv = await call("POST", "/api/room/revote", hal);
  assert.equal(rv.body.round, 2);
  let st = (await room("hal", "H")).body;
  assert.equal(st.revealed, false);
  assert.equal(st.votedCount, 0);
  assert.equal(st.round, 2);
  assert.equal((await call("POST", "/api/room/accept", hal)).status, 409);   // nothing revealed yet

  await call("POST", "/api/tasks/t1/vote", { ...hal, body: { card: 3 } });
  await call("POST", "/api/tasks/t1/vote", { user: "gus", client: "G", body: { card: 3 } });
  assert.equal((await call("POST", "/api/room/accept", { ...hal, body: { value: 4 } })).status, 400);   // not a card
  assert.equal((await call("POST", "/api/room/accept", { user: "gus", client: "G" })).status, 403);
  const acc = await call("POST", "/api/room/accept", { ...hal, body: { value: 3 } });
  assert.equal(acc.status, 200);
  assert.equal(acc.body.currentTaskId, "t2");                                 // next un-estimated task
  const t1 = (await call("GET", "/api/project", hal)).body.tasks.find(t => t.id === "t1");
  assert.equal(t1.effort, 3);

  // last task: accept with the default (card nearest the average) -> game finished
  await call("POST", "/api/tasks/t2/vote", { ...hal, body: { card: 13 } });
  await call("POST", "/api/tasks/t2/vote", { user: "gus", client: "G", body: { card: 21 } });
  const fin = await call("POST", "/api/room/accept", hal);                    // avg 17 -> nearest card is 13 (tie -> lower)
  assert.equal(fin.body.effort, 13);
  assert.equal(fin.body.status, "finished");
  st = (await room("gus", "G")).body;
  assert.equal(st.status, "finished");
  assert.equal(st.tasksLeft, 0);

  // Revote on an already-estimated task while finished (host only) puts it back up
  assert.equal((await call("POST", "/api/room/select", { user: "gus", client: "G", body: { taskId: "t3" } })).status, 403);
  assert.equal((await call("POST", "/api/room/select", { ...hal, body: { taskId: "t3" } })).status, 200);
  assert.equal((await room("hal", "H")).body.currentTask.id, "t3");
  // end -> back to the waiting room
  assert.equal((await call("POST", "/api/room/end", hal)).body.status, "lobby");
  assert.equal((await room("gus", "G")).body.status, "lobby");
});

test("queue: a task queued before the game is the one that starts first", async () => {
  const hal = { user: "hal", client: "H" };
  assert.equal((await call("POST", "/api/room/queue", { ...hal, body: { taskId: "t3" } })).status, 200);
  assert.equal((await call("GET", "/api/project", hal)).body.session.queuedTaskId, "t3");
  const s = await call("POST", "/api/room/start", hal);
  assert.equal(s.body.currentTaskId, "t3");
  await call("POST", "/api/room/end", hal);
});

test("version/since: unchanged when nothing happened, bumps when somebody votes", async () => {
  await call("POST", "/api/projects", { body: { name: "Since" } });
  const sam = { user: "sam", client: "S", project: "Since" }, tia = { user: "tia", client: "T", project: "Since" };
  const t = (await call("POST", "/api/tasks", { ...sam, body: { task: "One" } })).body;
  await join("sam", "S", "Since"); await join("tia", "T", "Since");
  assert.equal((await call("POST", "/api/room/start", sam)).status, 200);

  const v = (await room("sam", "S", "Since")).body.version;
  const same = await call("GET", `/api/room?since=${v}`, sam);
  assert.equal(same.body.unchanged, true);
  assert.equal(same.body.participants, undefined);           // no payload when nothing changed

  await call("POST", `/api/tasks/${t.id}/vote`, { ...tia, body: { card: 3 } });
  const changed = (await call("GET", `/api/room?since=${v}`, sam)).body;
  assert.equal(changed.unchanged, undefined);
  assert.ok(changed.version > v);
  assert.equal(changed.votedCount, 1);
  assert.equal(changed.participants.find((p) => p.name === "tia").voted, true);
});

test("name collision: a different tab can't take a name that is in use", async () => {
  await join("dup", "TAB1", "strict");
  const clash = await join("dup", "TAB2", "strict");
  assert.equal(clash.status, 409);
  const login = await call("POST", "/api/login", { body: { user: "dup", project: "Strict", client: "TAB3" } });
  assert.equal(login.status, 409);
  const same = await call("POST", "/api/login", { body: { user: "dup", project: "Strict", client: "TAB1" } });
  assert.equal(same.status, 200);
  const noName = await call("POST", "/api/login", { body: { user: "  ", project: "Strict" } });
  assert.equal(noName.status, 400);
});

test("settings: late joiners off blocks joining a running game; auto-reveal off needs the host; coffee off blocks polls", async () => {
  // "dup" is host of strict; start the game
  assert.equal((await call("POST", "/api/room/start", { user: "dup", client: "TAB1", project: "Strict" })).status, 200);
  assert.equal((await join("late", "L", "strict")).status, 403);
  await call("POST", "/api/tasks/s1/vote", { user: "dup", client: "TAB1", project: "Strict", body: { card: 2 } });
  assert.equal((await room("dup", "TAB1", "strict")).body.revealed, false);       // everyone voted but autoReveal is off
  assert.equal((await call("POST", "/api/room/reveal", { user: "dup", client: "TAB1", project: "Strict" })).status, 200);
  assert.equal((await call("POST", "/api/room/coffee", { user: "dup", client: "TAB1", project: "Strict" })).status, 403);
});

test("coffee break: open, vote, results when everyone has voted, one poll at a time", async () => {
  await join("p1", "P1", "coffee"); await join("p2", "P2", "coffee");
  const open = await call("POST", "/api/room/coffee", { user: "p1", client: "P1", project: "coffee" });
  assert.equal(open.status, 200);
  assert.equal((await call("POST", "/api/room/coffee", { user: "p2", client: "P2", project: "coffee" })).status, 409);
  await call("POST", "/api/room/coffee/vote", { user: "p1", client: "P1", project: "coffee", body: { yes: true } });
  let c = (await room("p2", "P2", "coffee")).body.coffee;
  assert.equal(c.closed, false);
  assert.equal(c.voted, 1);
  assert.equal(c.yes, undefined);                                  // no tallies until everyone has voted
  await call("POST", "/api/room/coffee/vote", { user: "p2", client: "P2", project: "coffee", body: { yes: false } });
  c = (await room("p2", "P2", "coffee")).body.coffee;
  assert.equal(c.closed, true);
  assert.equal(c.yesPct, 50);
  assert.equal(c.majority, "tie");
});

test("existing endpoints keep working: add task without effort, patch effort, hidden votes, presence", async () => {
  const t = await call("POST", "/api/tasks", { user: "x", body: { task: "New" } });
  assert.equal(t.status, 201);
  assert.equal(t.body.effort, null);
  assert.equal((await call("PATCH", `/api/tasks/${t.body.id}`, { user: "x", body: { effort: 4 } })).status, 400);
  assert.equal((await call("PATCH", `/api/tasks/${t.body.id}`, { user: "x", body: { effort: 5 } })).body.effort, 5);
  assert.equal((await call("POST", "/api/presence", {})).status, 400);
  assert.equal((await call("POST", "/api/presence", { user: "carol" })).status, 200);
  assert.equal((await call("GET", "/api/config")).body.cards.length, 9);
});

test("deleting the task being voted on sends the room back to the waiting room", async () => {
  await join("dina", "D", "doomed");
  await call("POST", "/api/tasks", { user: "dina", client: "D", project: "doomed", body: { task: "Doomed" } });
  const id = (await call("GET", "/api/project", { user: "dina", client: "D", project: "doomed" })).body.tasks[0].id;
  assert.equal((await call("POST", "/api/room/start", { user: "dina", client: "D", project: "doomed" })).status, 200);
  assert.equal((await call("DELETE", `/api/tasks/${id}`, { user: "dina", client: "D", project: "doomed" })).status, 200);
  const st = (await room("dina", "D", "doomed")).body;
  assert.equal(st.status, "lobby");
  assert.equal(st.currentTask, null);
});

// ---------------------------------------------------------------------------------------------
// Tags ("Categorize" user story), server-side filters, offline users
// ---------------------------------------------------------------------------------------------
const B = { user: "amy", client: "AMY", project: "Board" };

test("tags: normalised on create (trim, lowercase, no duplicates), replaced on patch, string or array", async () => {
  const t = (await call("POST", "/api/tasks", { ...B, body: { task: "Laundry", tags: [" Chore ", "HOME", "chore", ""] } })).body;
  assert.deepEqual(t.tags, ["chore", "home"]);
  const fromString = (await call("POST", "/api/tasks", { ...B, body: { task: "Read", tags: "hw, School ,hw" } })).body;
  assert.deepEqual(fromString.tags, ["hw", "school"]);
  const patched = (await call("PATCH", `/api/tasks/${t.id}`, { ...B, body: { tags: ["work"] } })).body;
  assert.deepEqual(patched.tags, ["work"]);                          // replaces the whole list
  const cleared = (await call("PATCH", `/api/tasks/${t.id}`, { ...B, body: { tags: [] } })).body;
  assert.deepEqual(cleared.tags, []);
  const plain = (await call("POST", "/api/tasks", { ...B, body: { task: "No tags" } })).body;
  assert.deepEqual(plain.tags, []);
  for (const id of [t.id, fromString.id, plain.id]) await call("DELETE", `/api/tasks/${id}`, B);
});

test("tags: at most 10 per task, each at most 24 characters; old tasks without tags get []", async () => {
  const many = Array.from({ length: 15 }, (_, i) => "t" + i);
  const t = (await call("POST", "/api/tasks", { ...B, body: { task: "Lots", tags: [...many, "x".repeat(40)] } })).body;
  assert.equal(t.tags.length, 10);
  const long = (await call("PATCH", `/api/tasks/${t.id}`, { ...B, body: { tags: ["y".repeat(40)] } })).body;
  assert.equal(long.tags[0].length, 24);
  await call("DELETE", `/api/tasks/${t.id}`, B);
  const old = (await call("GET", "/api/project", B)).body.tasks.find((x) => x.id === "b4");
  assert.deepEqual(old.tags, []);
});

test("GET /api/project filters: ?tag, ?filter=mine|assigned|unassigned, ?status; allTags + unfiltered taskCount", async () => {
  const all = (await call("GET", "/api/project", B)).body;
  assert.deepEqual(all.allTags, ["chore", "hw", "work"]);
  assert.equal(all.taskCount, 4);
  const ids = async (q) => (await call("GET", "/api/project" + q, B)).body.tasks.map((t) => t.id);
  assert.deepEqual(await ids("?tag=HW"), ["b1", "b3"]);              // case-insensitive
  assert.deepEqual(await ids("?tag=hw&status=todo"), ["b1"]);
  assert.deepEqual(await ids("?filter=mine"), ["b1"]);               // assigned to amy (x-user)
  assert.deepEqual(await ids("?filter=assigned"), ["b1", "b3"]);
  assert.deepEqual(await ids("?filter=unassigned"), ["b2", "b4"]);
  assert.deepEqual(await ids("?status=done"), ["b3"]);
  assert.deepEqual(await ids("?tag=nothing"), []);
  const filtered = (await call("GET", "/api/project?tag=chore", B)).body;
  assert.equal(filtered.taskCount, 4);                               // total stays unfiltered
  assert.equal((await call("GET", "/api/project?filter=bogus", B)).status, 400);
  assert.equal((await call("GET", "/api/project?status=maybe", B)).status, 400);
});

test("offline users: people seen before but not online now come back in `offline`, most recent first", async () => {
  const p = (await call("GET", "/api/project", B)).body;
  assert.ok(p.online.includes("here"));
  assert.ok(p.online.includes("amy"));                               // the requester
  assert.deepEqual(p.offline, ["gone"]);
  // leaving with { offline: true } (tab closed) moves you from online to offline right away
  await call("POST", "/api/presence", { user: "cy", client: "CY", project: "Board" });
  assert.ok((await call("GET", "/api/project", B)).body.online.includes("cy"));
  await call("POST", "/api/room/leave", { user: "cy", client: "CY", project: "Board", body: { offline: true } });
  const after = (await call("GET", "/api/project", B)).body;
  assert.ok(!after.online.includes("cy"));
  assert.ok(after.offline.includes("cy"));                           // shown greyed out, not forgotten
  // ...and the name is free again for another tab straight away
  assert.equal((await call("POST", "/api/presence", { user: "cy", client: "OTHER", project: "Board" })).status, 200);
});

// ---------------------------------------------------------------------------------------------
// API-11: game passwords, access tokens / invite codes, tab identity
// ---------------------------------------------------------------------------------------------
test("password game: create returns a token; requests without it get 401 AUTH; login needs the password", async () => {
  const made = await call("POST", "/api/projects", { body: { name: "Secret", password: "hunter2" } });
  assert.equal(made.status, 201);
  assert.equal(made.body.hasPassword, true);
  assert.match(made.body.token, /^[0-9a-f]{32}$/);
  const token = made.body.token;

  const noToken = await call("GET", "/api/project", { user: "kim", project: "Secret" });
  assert.equal(noToken.status, 401);
  assert.equal(noToken.body.code, "AUTH");
  const withToken = await fetch(`http://localhost:${port}/api/project`, { headers: { "x-project": "Secret", "x-user": "kim", "x-token": token } });
  assert.equal(withToken.status, 200);
  const body = await withToken.json();
  assert.equal(body.hasPassword, true);
  assert.equal(body.inviteCode, token);

  const login = (b) => call("POST", "/api/login", { body: { project: "secret", user: "kim", client: "K", ...b } });
  const missing = await login({});
  assert.equal(missing.status, 401);
  assert.equal(missing.body.code, "PASSWORD");
  assert.equal((await login({ password: "wrong" })).status, 401);
  assert.equal((await login({ code: "0".repeat(32) })).status, 401);
  const ok = await login({ password: "hunter2" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.token, token);                                // same token every time (no storage needed)
  const viaInvite = await login({ code: token });                     // invite link: no password needed
  assert.equal(viaInvite.status, 200);
  assert.equal(viaInvite.body.token, token);
});

test("password game: the token also works in the JSON body (sendBeacon) and the query string (EventSource)", async () => {
  const token = (await call("POST", "/api/login", { body: { project: "Secret", user: "lu", client: "LU", password: "hunter2" } })).body.token;
  const viaQuery = await fetch(`http://localhost:${port}/api/room?project=Secret&user=lu&client=LU&token=${token}`);
  assert.equal(viaQuery.status, 200);
  const viaBody = await fetch(`http://localhost:${port}/api/room/leave`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project: "Secret", user: "lu", client: "LU", token }) });
  assert.equal(viaBody.status, 200);
  const badQuery = await fetch(`http://localhost:${port}/api/room?project=Secret&user=lu&client=LU&token=nope`);
  assert.equal(badQuery.status, 401);
});

test("password change: host only, old tokens stop working, removing it opens the game again", async () => {
  const old = (await call("POST", "/api/login", { body: { project: "Secret", user: "mo", client: "MO", password: "hunter2" } })).body.token;
  const as = (user, client, token, extra = {}) => fetch(`http://localhost:${port}${extra.path || "/api/room/join"}`, {
    method: extra.method || "POST",
    headers: { "Content-Type": "application/json", "x-project": "Secret", "x-user": user, "x-client": client, "x-token": token },
    body: (extra.method || "POST") === "GET" ? undefined : JSON.stringify(extra.body || {}),
  });
  assert.equal((await as("mo", "MO", old)).status, 200);                     // mo is host (first in)
  assert.equal((await as("ned", "NED", old)).status, 200);
  const guest = await as("ned", "NED", old, { path: "/api/project/password", method: "PUT", body: { password: "x" } });
  assert.equal(guest.status, 403);
  const spoof = await as("mo", "NOT-MO", old, { path: "/api/project/password", method: "PUT", body: { password: "x" } });
  assert.equal(spoof.status, 403);                                           // right name, wrong tab

  const changed = await as("mo", "MO", old, { path: "/api/project/password", method: "PUT", body: { password: "new-pass" } });
  assert.equal(changed.status, 200);
  const fresh = (await changed.json()).token;
  assert.notEqual(fresh, old);
  assert.equal((await as("mo", "MO", old, { path: "/api/room", method: "GET" })).status, 401);
  assert.equal((await fetch(`http://localhost:${port}/api/room`, { headers: { "x-project": "Secret", "x-user": "mo", "x-client": "MO", "x-token": fresh } })).status, 200);

  const removed = await as("mo", "MO", fresh, { path: "/api/project/password", method: "PUT", body: { password: "" } });
  assert.equal((await removed.json()).token, null);
  const open = await call("GET", "/api/project", { user: "mo", client: "MO", project: "Secret" });
  assert.equal(open.status, 200);
  assert.equal(open.body.hasPassword, false);
  assert.equal(open.body.inviteCode, null);
});

test("open games: create/login return token null and need no token (unchanged behaviour)", async () => {
  const made = await call("POST", "/api/projects", { body: { name: "Open", password: "" } });
  assert.equal(made.body.token, null);
  assert.equal(made.body.hasPassword, false);
  const login = await call("POST", "/api/login", { body: { project: "Open", user: "ola", client: "O" } });
  assert.equal(login.status, 200);
  assert.equal(login.body.token, null);
  assert.equal((await call("POST", "/api/projects", { body: { name: "Long", password: "p".repeat(101) } })).status, 400);
  assert.equal((await call("POST", "/api/projects", { body: { name: "__proto__" } })).status, 400);
});

test("tab identity: room actions need x-client, and a name in use by one tab can't act from another", async () => {
  await call("POST", "/api/projects", { body: { name: "Ident" } });
  const noClient = await call("POST", "/api/room/join", { user: "pia", project: "Ident" });
  assert.equal(noClient.status, 400);
  assert.equal((await join("pia", "P1", "Ident")).status, 200);               // pia (P1) is host
  assert.equal((await call("POST", "/api/tasks", { user: "pia", client: "P1", project: "Ident", body: { task: "X" } })).status, 201);
  const hijack = await call("POST", "/api/room/start", { user: "pia", client: "EVIL", project: "Ident" });
  assert.equal(hijack.status, 409);                                          // name already held by another tab
  const noId = await call("POST", "/api/room/start", { user: "pia", project: "Ident" });
  assert.equal(noId.status, 400);
  assert.equal((await call("POST", "/api/room/start", { user: "pia", client: "P1", project: "Ident" })).status, 200);
});

// ---------------------------------------------------------------------------------------------
// RT-2: Server-Sent Events
// ---------------------------------------------------------------------------------------------
// Opens GET /api/events and returns { next(), close() }; next() resolves with the next { event, data } frame.
function openStream(query) {
  const ctrl = new AbortController();
  const frames = [], waiters = [];
  let buf = "";
  const push = (f) => { const w = waiters.shift(); if (w) w(f); else frames.push(f); };
  const ready = fetch(`http://localhost:${port}/api/events?${new URLSearchParams(query)}`, { signal: ctrl.signal }).then(async (res) => {
    if (res.status !== 200) { push({ status: res.status, data: await res.json() }); return res; }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const raw = buf.slice(0, i); buf = buf.slice(i + 2);
            let event = "message", data = "";
            for (const line of raw.split("\n")) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) data += line.slice(5).trim();
            }
            if (data) push({ event, data: JSON.parse(data) });
          }
        }
      } catch { /* aborted */ }
    })();
    return res;
  });
  return {
    ready,
    next: (ms = 4000) => new Promise((resolve, reject) => {
      const f = frames.shift();
      if (f) return resolve(f);
      const t = setTimeout(() => reject(new Error("no event within " + ms + "ms")), ms);
      waiters.push((x) => { clearTimeout(t); resolve(x); });
    }),
    close: () => ctrl.abort(),
  };
}

test("SSE: the stream sends the room state at once, pushes changes, and counts as being in the room", async () => {
  await call("POST", "/api/projects", { body: { name: "Live" } });
  await join("quin", "Q", "Live");
  const s = openStream({ project: "Live", user: "quin", client: "Q" });
  const first = await s.next();
  assert.equal(first.event, "message");
  assert.equal(first.data.status, "lobby");
  assert.equal(first.data.host, "quin");
  assert.equal(first.data.me.isHost, true);

  await join("rae", "R", "Live");                                            // somebody else arrives
  const second = await s.next();
  assert.equal(second.data.participants.length, 2);
  assert.ok(second.data.version > first.data.version);

  // the stream is quin's heartbeat: the server keeps refreshing quin's lastSeen while it is open
  const seen = async () => Date.parse((await call("GET", "/api/project", { user: "rae", client: "R", project: "Live" })).body.users.quin.lastSeen);
  const before = await seen();
  await new Promise((r) => setTimeout(r, 4200));                            // > TOUCH_WRITE_MS (3s) + one tick
  assert.ok(await seen() > before, "lastSeen should move while the stream is open");
  assert.equal((await room("rae", "R", "Live")).body.host, "quin");
  s.close();
});

test("SSE: refuses a name used by another tab (409) and a protected game without a token (401)", async () => {
  await join("sid", "S1", "Live");
  const clash = openStream({ project: "Live", user: "sid", client: "S2" });
  const r = await clash.next();
  assert.equal(r.status, 409);
  const token = (await call("POST", "/api/projects", { body: { name: "Locked", password: "pw" } })).body.token;
  const prot = openStream({ project: "Locked", user: "x", client: "X" });
  assert.equal((await prot.next()).status, 401);
  const allowed = openStream({ project: "Locked", user: "x", client: "X", token });
  assert.equal((await allowed.next()).data.project, "Locked");
  allowed.close();
});

test("revote after a finished game: anyone can queue an estimated task, which reopens the waiting room", async () => {
  await call("POST", "/api/projects", { body: { name: "Again" } });
  const una = { user: "una", client: "U", project: "Again" }, vic = { user: "vic", client: "V", project: "Again" };
  const done = (await call("POST", "/api/tasks", { ...una, body: { task: "Done one", effort: 5 } })).body;
  const t = (await call("POST", "/api/tasks", { ...una, body: { task: "Last one" } })).body;
  await join("una", "U", "Again"); await join("vic", "V", "Again");
  await call("POST", "/api/room/start", una);
  await call("POST", `/api/tasks/${t.id}/vote`, { ...una, body: { card: 2 } });
  await call("POST", `/api/tasks/${t.id}/vote`, { ...vic, body: { card: 2 } });
  assert.equal((await call("POST", "/api/room/accept", una)).body.status, "finished");

  // vic (not the host) presses Revote on the board: allowed, because nobody is voting any more
  const q = await call("POST", "/api/room/queue", { ...vic, body: { taskId: done.id } });
  assert.equal(q.status, 200);
  const st = (await room("una", "U", "Again")).body;
  assert.equal(st.status, "lobby");                                          // everyone is back in the waiting room
  assert.equal(st.queuedTaskId, done.id);
  assert.equal(st.currentTask, null);
  const started = await call("POST", "/api/room/start", una);
  assert.equal(started.body.currentTaskId, done.id);                         // the estimated task is up for a revote
  // while that game runs, queuing is refused (switching tasks mid-game stays host-only via /select)
  assert.equal((await call("POST", "/api/room/queue", { ...vic, body: { taskId: t.id } })).status, 409);
});
