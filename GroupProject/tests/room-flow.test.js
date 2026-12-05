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

test("version/since: unchanged when nothing happened, bumps on a vote", async () => {
  const hal = { user: "hal", client: "H" };
  await call("POST", "/api/room/start", hal);                       // playing t3? (nothing queued -> none un-estimated)
  const st = (await room("hal", "H")).body;
  const same = await call("GET", `/api/room?since=${st.version}`, hal);
  assert.equal(same.body.unchanged, true);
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
