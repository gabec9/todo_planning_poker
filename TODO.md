# Planning Poker — TODO roadmap

Goal: skin the site with the Figma wireframes (`Planning Poker.fig`), replace the Fibonacci **effort dropdowns**
with a **Join vote / Revote** button that opens the poker game UI, and add a **waiting room** so people vote
together in real time (first person in gets the **Start game** button).

**Status:** everything below is built and tested except **DS-1**, which needs the Figma app itself (see the note there).
RT-2 (SSE), API-11 (passwords / invite codes / tab identity), TEST-6 (checklist) and DOC-2 are done, plus the
"Categorize" user story (task tags) and the two leftover code TODOs (server-side filters, offline users).
There are no `TODO` comments left in the code.

Related docs: [`design/FRAME_MAP.md`](design/FRAME_MAP.md) (Figma → pages) ·
[`docs/LOBBY_AND_GAME_FLOW.md`](docs/LOBBY_AND_GAME_FLOW.md) (waiting room, round rules, API + data model sketch) ·
screenshots in `GroupProject/public/images/figma/`.

---

## 0. Decisions (taken - the recommended answer in *italics* was used)
Change any of these by editing the noted place. Details in `docs/LOBBY_AND_GAME_FLOW.md#open-questions`.

- [x] **Q1 Card values.** Figma shows **9** cards, server accepts **10** (0,1,2,3,5,8,13,21,40,100). *Drop one (probably 0) or add a `?`/☕ card — pick, then make server + UI match.*
- [x] **Q2 Who finalizes the estimate?** Results show an average (e.g. 3.66) but `effort` must be a Fibonacci value. *Host confirms; prefill with the card nearest the average.*
- [x] **Q3 Who can reveal / revote?** *Host only; auto-reveal when everyone has voted (host can still force).*
- [x] **Q4 Late joiners mid-game.** *May join and vote in the current round if it isn't revealed yet.*
- [x] **Q5 Invite method.** Figma has an email list + QR code; app has no accounts or email. *Invite link + QR code; "People with access" = people currently in the room.*
- [x] **Q6 Create Game toggles.** Figma shows 3 unlabeled toggles. *Auto-reveal, allow late joiners, coffee-break votes.*
- [x] **Q7 Product name.** Site says "Deck Of Stories", Figma says "Planning Poker".
- [x] **Q8 Missing designs.** No Figma frame for: waiting room, join-by-link (name only), add-task form, task detail/user stories, group notes, effort summary table, login errors. *Build from the existing components, or add frames.*
- [x] **Q9 Layout width.** Frames are 768×960 (tablet portrait). *Centered 768px column first, responsive pass later.*

## 1. Design assets & design system (DS)
- [x] Export every Figma frame + component to PNG/SVG → `GroupProject/public/images/figma/` (done; the .fig had no embedded raster images — `images/` inside it is empty)
- [x] Extract Figma variables → `design/tokens.json` (done)
- [ ] **DS-1** Re-export from Figma itself if any frame looks off (my renderer is wireframe-grade; see `design/tools/README.md`). *Can't be done from code: needs someone with the Figma desktop/web app to open `Planning Poker.fig` and use File -> Export. The current exports are good enough for every page built so far.*
- [x] **DS-2** Export logo, avatar, coffee-cup, task-list and chevron icons as standalone SVGs → `public/images/icons/`
- [x] **DS-3** Export the landing illustration (people around table) as standalone SVG
- [x] **DS-4** Produce real images for the *How to play* frame (currently two gray X placeholders)
- [x] **DS-5** Create `public/css/app.css`: CSS variables from `tokens.json` (Inter, grays `#1e1e1e/#303030/#757575/#d9d9d9/#f3f3f3`, 8px radius, 1px strokes), base buttons (primary dark / secondary gray), inputs, cards
- [x] **DS-6** Load Inter (self-host or Google Fonts)
- [x] **DS-7** Shared shell `public/js/shell.js` rendering **App Header** (logo · Tutorial · Player ▾ menu) and **App Footer** (☕ coffee · Invite Players · Tasks ☰) on every page
- [x] **DS-8** Reusable pieces matching components: **Vote Card**, **Table Card** (face-down/up), **Task Box**, **Task Item**, **Player Chip**

## 2. Re-skin existing pages to Figma (UI)
- [x] **UI-1** `index.html` → frame 01 Landing (illustration, Start game = primary, Resume game = secondary; keep the existing "Resume disabled without session" check)
- [x] **UI-2** `login.html` → frame 02 Create Game (name + toggles). Add separate **Join** page/state for invite links (needs design — Q8). Do the existing TODO: auto-join after create.
- [x] **UI-3** Invite panel → frame 03 (link + QR + who's in the room). Pick a QR approach (npm `qrcode` or client-side lib) — adds a dependency, confirm first.
- [x] **UI-4** `board.html` → frame 10 Tasks Panel: *In progress* / *Completed* columns of Task Items, `Tasks | n` count, add-task button
- [x] **UI-5** Keep (restyled) board features that have no frame: assign Take/Release, filters, task detail + user stories, group notes, effort summary table, presence chips
- [x] **UI-6** `tutorial.html` → frame 09 How to Play (reached from header **Tutorial**)
- [x] **UI-7** Frame 08 **Tasks Complete!** end screen (3 buttons — labels not in Figma; suggest *View summary / Back to board / New game*)
- [x] **UI-8** Responsive pass (Q9) and keyboard/aria for cards (cards are buttons; selected = `aria-pressed`)

## 3. Join vote / Revote button replaces the effort dropdowns (VOTE)
Dropdown locations to remove in `board.html`: `#newEffort` (add-task form), per-task `eff` select in the list, `#dEffort` in the detail panel.
- [x] **VOTE-1** Remove `#newEffort` and the `effort` field from `addTask()`. New tasks start with `effort: null` (estimate now comes from voting). Keep server `effort` param working for backward compat/tests.
- [x] **VOTE-2** Per-task button replaces the select. Label rules: **Join vote** when `effort == null`; **Revote** when the task already has an estimate (or a revealed round). Disabled with tooltip if the room isn't joinable.
- [x] **VOTE-3** Same button in the detail panel; show the current estimate as read-only text.
- [x] **VOTE-4** Click behavior: no game running → go to the waiting room for this project (this task queued first); game running → open `game.html` on the room's current task. *Revote* is host-only once a game is running (Q3).
- [x] **VOTE-5** Keep the **Done** button gate (assignee + effort) — it now depends on a finished vote.
- [x] **VOTE-6** `game.html` (frames 04–07): "Pick your card!" · Task Box · player table cards (white = not voted, dark = voted, flipped on reveal) · **Complexity:** card row · selected card raised with ▲ (05)
- [x] **VOTE-7** Results view (06): vote distribution bars, **Average**, per-player revealed cards, action button(s)
- [x] **VOTE-8** Revote confirm (07): "Revote?" with primary/secondary buttons → clears votes, new round
- [x] **VOTE-9** Accept result → writes `task.effort`, advances to next un-estimated task; none left → frame 08
- [x] **VOTE-10** Coffee break (frames 11–12, ☕ footer icon): yes/no poll, "n out of m votes so far", then % results. *Lowest priority; see phase 6.*
- [x] **VOTE-11** `board.html` auto-refresh currently pauses while inputs/selects are focused — make sure the game view uses its own refresh path (RT-1) so votes never stall.

## 4. Waiting room (LOBBY)
- [x] **LOBBY-1** Room = existing project name (no new entity). Add `project.session` + `joinedAt` per user (see data model in flow doc)
- [x] **LOBBY-2** `POST /api/room/join` on entering; server records join order (monotonic sequence, not just timestamp)
- [x] **LOBBY-3** **Host = earliest-joined active participant.** Derived on the server, never trusted from the client
- [x] **LOBBY-4** Host succession: if host's heartbeat lapses (or explicit leave), next earliest becomes host. Short grace (~15s) so a page refresh keeps your place in line
- [x] **LOBBY-5** `lobby.html`: player chips list, "n players waiting", **Start game** button (host only) / "Waiting for host…" (others); invite panel reachable from footer
- [x] **LOBBY-6** `POST /api/room/start` — host only (403 otherwise), requires ≥1 un-estimated task (else show "First create tasks" → Tasks panel), flips `status: lobby → playing`
- [x] **LOBBY-7** All lobby clients auto-navigate to `game.html` when status becomes `playing`
- [x] **LOBBY-8** Leave detection: `navigator.sendBeacon('/api/room/leave')` on `pagehide` + heartbeat timeout fallback
- [x] **LOBBY-9** Room auto-resets to idle when nobody is active (also handles server restart with stale `playing`)
- [x] **LOBBY-10** Duplicate names: two people entering "Sam" currently share votes/presence. Add per-tab `clientId` (sessionStorage) sent as `x-client`, and either reject or suffix duplicates. Also remove the `"anonymous"` fallback in `login.html`.
- [x] **LOBBY-11** "End game" (host) → back to lobby or board

## 5. Real-time sync (RT)
Current board polls every 5s and pauses while typing — too slow for synchronized voting.
- [x] **RT-1** `GET /api/room?since=<version>` returns the full room state, or `304`-style "no change". Poll every ~1s on lobby/game pages. Bump `session.version` on every mutation.
- [x] **RT-2** Server-Sent Events (`GET /api/events?project=&user=&client=&token=`), no new deps. Identity goes in the query string (EventSource can't send headers). The stream pushes room state right after every change and once a second for time-based changes (host hand-over, empty-room reset), and counts as the heartbeat. `public/api.js` `pollRoom()` uses it by default and falls back to 1s polling if the stream can't open or keeps dropping (force polling with `sessionStorage.noSse = "1"`).
- [x] **RT-3** Hide other players' cards until reveal (server already strips `votes` when `revealed === false`; keep that invariant and test it)
- [x] **RT-4** Concurrency: `db.js` is sync read-modify-write of one JSON file, so handlers are atomic in one process. Don't introduce `await` between `db.read()` and `db.write()` in new handlers.
- [x] **RT-5** Write churn: presence already rewrites `data.json` every 10s per user; consider keeping lobby/presence in memory and persisting only tasks/votes/efforts

## 6. Server API & data (API)
See flow doc for payloads.
- [x] **API-1** `db.js`: document + backfill `session`, `users[name].joinedAt/joinSeq`, optional `task.history` (previous rounds)
- [x] **API-2** `GET /api/project` also returns `session` summary (status, host, currentTaskId) so board buttons can pick labels (VOTE-2)
- [x] **API-3** `POST /api/tasks/:id/vote {card}` — validate against the card list, participants only, rejected after reveal
- [x] **API-4** `POST /api/room/reveal` (host, or auto when all active participants voted)
- [x] **API-5** `POST /api/room/revote` (host) — clear votes, `revealed=false`, `round++`, optionally archive the old round
- [x] **API-6** `POST /api/room/accept {value}` (host) — validates Fibonacci, sets `task.effort`, advances `currentTaskId`
- [x] **API-7** `requireHost` middleware
- [x] **API-8** Coffee break: `POST /api/room/coffee`, `POST /api/room/coffee/vote`, results in room state
- [x] **API-9** Unify the card list (`fib` in `server.js` and `FIB` in `board.html`) into one source served by `GET /api/config`
- [x] **API-10** Compute `average`, `distribution`, `agreement` server-side for results (06)
- [x] **API-11** Real access control without accounts:
  - **Game password** (optional, Create Game screen): stored as a salted scrypt hash. `POST /api/login` needs `{password}` or the invite code `{code}` and returns an access **token**; every request then sends it as `x-token` (or `token` in the body / query string for sendBeacon / EventSource). No token -> `401 {code:"AUTH"}`. Open games work exactly as before (`token: null`).
  - **Invite code** = the token. The invite link becomes `join.html?project=...&code=...`, so invited people skip the password.
  - `PUT /api/project/password {password}` (host only; `""` removes it) changes it, which invalidates old tokens and invite links.
  - **Tab identity**: room actions must send `x-client`, and a name is bound to the tab using it, so nobody can act as another player - or as the host - by typing their name. `requireHost` checks the tab too.
  - Still not accounts: anyone who knows the game password can pick any *free* name. Good enough for a team tool; real user accounts would be the next step.

## 7. Tests & docs (TEST / DOC)
Existing: `GroupProject/tests/TodoApiTest.java` (starts the server, 15 tests, 6 skipped). Keep passing — new endpoints are additive.
- [x] **TEST-1** Host assignment: first joiner is host; second isn't; host leaves → second becomes host
- [x] **TEST-2** `start` as non-host → 403; with no tasks → 400
- [x] **TEST-3** Vote hidden until reveal; one vote per user, last write wins until reveal; vote after reveal rejected
- [x] **TEST-4** Revote clears votes and increments round; accept writes Fibonacci `effort`; non-Fibonacci rejected
- [x] **TEST-5** Un-skip / review the 6 skipped tests
- [x] **TEST-6** Manual two-browser checklist (host + guest): [`docs/MANUAL_TEST_CHECKLIST.md`](docs/MANUAL_TEST_CHECKLIST.md). Every step was run in two isolated headless-Chrome sessions and passed.
- [x] **DOC-1** Update `README.md` layout + API once built
- [x] **DOC-2** README + checklist: `PORT=3001 npm start` starts a *separate* server with its own data, so it is *not* how to test multiplayer — use two browser profiles / a private window against one server

## 8. User stories & leftovers (STORY)
- [x] **STORY-1** "Categorize" user story: tasks have **tags** (`hw`, `chore`, `work`, ...). Add them in the add-task form, the Tasks sheet or the task detail panel (comma separated); they show as chips on task items and in the game's Task Box; the board has a tag filter row. Server: `tags` on `POST/PATCH /api/tasks` (array or comma string; trimmed, lowercased, unique, max 10 x 24 chars).
- [x] **STORY-2** Old code TODO "move filtering server-side if lists get big": `GET /api/project?filter=all|unassigned|assigned|mine&tag=&status=todo|done`, plus `taskCount` (unfiltered) and `allTags`.
- [x] **STORY-3** Old code TODO "should offline users appear greyed out?": yes. `GET /api/project` returns `offline` (seen before, not online now, most recent first) and the board shows them greyed out. Closing the tab moves you there at once (and frees your name).
- [x] **STORY-4** `userStories.txt` lists every built feature as a user story with priority and story points.

## Implementation notes
- **Q1:** 9 cards (0,1,2,3,5,8,13,21,40), served from `GET /api/config`; the board no longer has its own list.
- **Q3 / Create Game toggles (Q6):** stored per project as `settings` = `autoReveal`, `lateJoiners`, `coffee` (all default ON; the Figma shows the first toggle off, flip it in `login.html` if you prefer).
- **Q5:** invite = link to `join.html?project=...` + QR code (vendored MIT lib `public/js/vendor/qrcode.js`, **no new npm dependency**).
- **Q7:** the site is called "Planning Poker" everywhere.
- Room logic lives in `server.js` + `db.js` (not `rooms.js`, which was removed) because `TodoApiTest.java` only copies those two files into its temp dir.
- Node tests for the room API: `cd GroupProject && node --test tests/room-flow.test.js` (22 tests).
- Java tests: `cd GroupProject/tests && mvn test` (59 tests, none skipped).

## Suggested order
1. Decisions (Q1–Q9) → 2. DS-5..8 (CSS + shell) → 3. API-1,3..7 + LOBBY-1..4 → 4. `lobby.html` + `game.html` (VOTE-6..9, LOBBY-5..7) with RT-1 →
5. Swap dropdowns for the button (VOTE-1..5) → 6. Re-skin remaining pages (UI-*) → 7. Coffee break, end screen, tutorial, polish.
