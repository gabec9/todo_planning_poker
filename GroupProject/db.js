// JSON-file "database". Shape (v3, current):
// { "projects": { "<lowercased name>": {
//     "name": "...", "note": "...",
//     "auth": null,            // optional game password: { "salt": "hex", "hash": "hex" } (scrypt); null = open game
//     "settings": { "autoReveal": true, "lateJoiners": true, "coffee": true },   // chosen on the Create Game screen
//     "joinCounter": 3,        // last join sequence handed out (monotonic; host = lowest active joinSeq)
//     "users": { "<name>": {
//         "lastSeen": "ISO",   // online anywhere (board heartbeat / room polling)
//         "joinSeq": 0,        // 0 = never joined the waiting room; otherwise join order
//         "joinedAt": null,    // ISO of the join that got joinSeq
//         "leftAt": null,      // ISO if they left the room (sendBeacon); cleared on re-join
//         "clientId": ""       // per-tab id (sessionStorage) so two people can't share one name
//     } },
//     "session": {             // the one poker room of this project (Room = project)
//         "status": "idle",    // "idle" | "lobby" | "playing" | "finished"
//         "currentTaskId": null, "queuedTaskId": null,
//         "round": 1, "startedAt": null,
//         "version": 0,        // ++ on every change; clients poll GET /api/room?since=<version>
//         "sig": "",           // participants signature, used to bump version when people come/go
//         "emptySince": null,  // ms timestamp: room resets to idle after being empty for a while
//         "coffee": null       // { id, openedBy, votes: { "<user>": true|false }, closed }
//     },
//     "tasks": [ {
//       "id": "", "task": "", "note": "", "assignee": null,
//       "effort": null,          // number|null, the agreed/final estimate
//       "userStories": "",       // shown when a task is clicked
//       "tags": [],              // categories, e.g. ["hw", "chore", "work"] (lowercase, unique)
//       "status": "todo",        // "todo" | "done"
//       "completedAt": null,     // ISO string|null, set when status becomes "done"
//       "votes": {},             // poker round: { "<user>": card }
//       "revealed": false,       // true once cards are flipped
//       "history": []            // finished rounds: { round, votes, average, agreedEffort }
//     } ]
// } },
//   "secret": "hex"            // server key that signs access tokens / invite codes (created on first run)
// }
// Old data.json files still load: read() backfills any missing field (see backfill()).
const fs = require("fs");
const crypto = require("crypto");
const FILE = require("path").join(__dirname, "data.json");

const keyOf = (name) => (name || "").trim().toLowerCase(); // case-insensitive project lookup

const DEFAULT_SETTINGS = { autoReveal: true, lateJoiners: true, coffee: true };

// Tags: accept an array or a comma-separated string; trim, lowercase, drop empties/duplicates.
// Limits keep the board readable: at most MAX_TAGS tags of at most MAX_TAG_LEN characters each.
const MAX_TAGS = 10;
const MAX_TAG_LEN = 24;
function normalizeTags(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const out = [];
  for (const item of list) {
    const tag = String(item ?? "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, MAX_TAG_LEN);
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length === MAX_TAGS) break;
  }
  return out;
}

// Fills in anything missing on one project. ??= only fills null/undefined, so existing values are kept.
function backfill(p) {
  p.note ??= "";
  p.auth ??= null;
  p.users ??= {};
  p.tasks ??= [];

  // settings: keep only known boolean keys, defaults for the rest
  const given = p.settings && typeof p.settings === "object" ? p.settings : {};
  p.settings = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    p.settings[k] = typeof given[k] === "boolean" ? given[k] : DEFAULT_SETTINGS[k];
  }

  p.session ??= {};
  const s = p.session;
  s.status ??= "idle";
  s.currentTaskId ??= null;
  s.queuedTaskId ??= null;
  s.round ??= 1;
  s.startedAt ??= null;
  s.version ??= 0;
  s.sig ??= "";
  s.emptySince ??= null;
  s.coffee ??= null;

  for (const u of Object.values(p.users)) {
    u.joinSeq ??= 0;
    u.joinedAt ??= null;
    u.leftAt ??= null;
  }
  p.joinCounter ??= Object.values(p.users).reduce((m, u) => Math.max(m, u.joinSeq || 0), 0);

  for (const t of p.tasks) {
    t.assignee ??= null;
    t.effort ??= null;
    t.userStories ??= "";
    t.tags = normalizeTags(t.tags);
    t.status ??= "todo";
    t.completedAt ??= null;
    t.votes ??= {};
    t.revealed ??= false;
    t.history ??= [];
  }
  return p;
}

function read() {
  if (!fs.existsSync(FILE)) fs.writeFileSync(FILE, JSON.stringify({ projects: {} }, null, 2));
  const data = JSON.parse(fs.readFileSync(FILE, "utf8"));
  data.projects ??= {};
  for (const p of Object.values(data.projects)) backfill(p);
  // The signing key must be stable across requests, so a newly made one is saved straight away.
  if (typeof data.secret !== "string" || data.secret.length < 32) {
    data.secret = crypto.randomBytes(32).toString("hex");
    write(data);
  }
  return data;
}

// Write to a temp file then rename, so a crash mid-write can't leave a half-written data.json.
function write(data) {
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, FILE);
}

module.exports = { read, write, keyOf, backfill, normalizeTags, DEFAULT_SETTINGS, MAX_TAGS, MAX_TAG_LEN };
