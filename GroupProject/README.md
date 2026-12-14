# Deck of Stories

    npm install
    npm start        # http://localhost:3000

Data lives in `data.json` (auto-created). Login = project (game) name, case-insensitive, plus the game's password if it has one
(or the invite code from an invite link). Names must be unique per browser tab.

### Testing multiplayer on one computer
Run **one** server and open it in two browser sessions that don't share `sessionStorage`: two browser profiles,
a normal + a private window, or two different browsers. Don't start a second server with `PORT=3001 npm start` for the
second player - that is a separate server with its own `data.json`, so the players never see each other.
(`PORT=3001 npm start` is only for when port 3000 is already taken.) Step-by-step: `docs/MANUAL_TEST_CHECKLIST.md`.

## How it plays
1. **Start game** (landing) -> *Create game*: name, your name, optional password, 3 toggles (auto-reveal, late joiners, coffee votes). Others join via the invite link / QR code (`join.html`, carries the invite code so no password is needed) or the Join form (needs the password).
2. Everyone lands in the **waiting room** (`lobby.html`). The first person in is the **host** and presses *Start game*.
3. In `game.html` everyone picks a card; the host reveals (or it auto-reveals), then **Accept**s an estimate (saved on the task) or **Revote**s. When no un-estimated task is left: *Tasks Complete!*.
4. On the board (`board.html`) each task has a **Join vote / Revote** button instead of an effort dropdown. Tasks can have **tags** (hw, chore, work, ...) and the board filters by tag; people who were here but are offline show greyed out.
5. Header: Tutorial, player menu (leave game / log out). Footer: coffee-break poll, Invite Players, Tasks panel.

## Layout
- `db.js`            read/write JSON file (atomic write), `keyOf()`, `backfill()` for old data files
- `server.js`        Express API: login, projects, tasks, notes, presence, and the room (lobby/vote/reveal/revote/accept/coffee)
- `public/index.html` landing - `login.html` create/join - `join.html` invite link - `lobby.html` waiting room - `game.html` voting - `board.html` tasks - `tutorial.html`
- `public/api.js`     fetch helper, per-tab client id + access token, room updates (SSE with 1s polling fallback), leave beacon
- `public/js/shell.js` shared header/footer, bottom sheets (Tasks, Invite, Coffee), card/chip components
- `public/css/app.css` design system (Figma tokens, self-hosted Inter in `public/fonts`)
- `public/images/`    Figma exports (`figma/`), icons, landing illustration, tutorial images
- `tests/`            `TodoApiTest.java` (JUnit 5 via Maven: `cd tests && mvn test`, 59 tests - tasks, effort, presence, waiting room / voting / coffee / settings, tags + filters, passwords, SSE) and `room-flow.test.js` (`node --test tests/room-flow.test.js`, 22 tests, same server, no Maven needed). Both start a throwaway copy of the server; your `data.json` is never touched.

## API (all take `x-project`, `x-user`, `x-client` and - for password games - `x-token` headers)
The same four can be sent as `project`/`user`/`client`/`token` in the JSON body (sendBeacon) or the query string (EventSource).

| Endpoint | Purpose |
|---|---|
| `POST /api/projects {name, settings?, password?}` | create a game; returns `token` (null for open games) |
| `POST /api/login {project, user, client, password? \| code?}` | check name + password/invite code; returns `token`. 401 `PASSWORD`, 409 name in use |
| `GET /api/project?filter=all\|unassigned\|assigned\|mine&tag=&status=todo\|done` | board data: tasks (filtered if asked), `taskCount`, `allTags`, `online`, `offline`, `session`, `settings`, `hasPassword`, `inviteCode` |
| `PUT /api/project/password {password}` *H* | set / change / remove (`""`) the password; old tokens + invite links stop working |
| `POST /api/tasks {task, note?, userStories?, tags?}`, `PATCH /api/tasks/:id`, `DELETE /api/tasks/:id` | tasks (`tags`: array or "a, b"; replaces the list on PATCH) |
| `POST /api/presence`, `GET /api/project/effort`, `GET /api/project/completed`, `PUT /api/project/note` | presence heartbeat, effort summary, completed list, group notes |

Room endpoints (see `docs/LOBBY_AND_GAME_FLOW.md`; host = earliest-joined active participant, computed per request; host-only marked *H*):

| Endpoint | Purpose |
|---|---|
| `GET /api/config` | card list + default settings |
| `POST /api/room/join`, `/leave` | enter / leave the waiting room (leave is sent with `sendBeacon`) |
| `GET /api/room?since=<version>` | whole room state, or `{unchanged:true}`; polled ~1/s, doubles as heartbeat. Other players' cards are only included after reveal |
| `GET /api/events?project=&user=&client=&token=` | same state as a Server-Sent Events stream (pushed on every change; also the heartbeat). `event: fail` = refused (e.g. name taken) |
| `POST /api/room/queue {taskId}` | task to vote on first when the game starts |
| `POST /api/room/start` *H*, `/end` *H* | lobby -> playing, back to lobby |
| `POST /api/tasks/:id/vote {card}` | cast / change your card (409 after reveal) |
| `POST /api/room/reveal` *H*, `/revote` *H*, `/accept {value?}` *H*, `/select {taskId}` *H* | round control |
| `POST /api/room/coffee`, `/coffee/vote {yes}`, `/coffee/close` *H* | coffee-break poll |

Room actions need the tab's client id, and a name belongs to the tab using it, so host checks can't be bypassed by typing the host's name. For a private game, set a password (see API-11 in `TODO.md`).

## Data shape
See the header comment of `db.js` (v3: `settings`, `session`, `auth`, users' `joinSeq`, tasks' `votes`/`revealed`/`history`/`tags`, and the top-level signing `secret`). Older `data.json` files are upgraded automatically on load.

## Roadmap
`TODO.md` has the checklist (all done except DS-1, a Figma re-export); `design/FRAME_MAP.md` maps each Figma frame to a page; `userStories.txt` (repo root) lists the features as user stories.
