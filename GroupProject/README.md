# Planning Poker

    npm install
    npm start        # http://localhost:3000

Data lives in `data.json` (auto-created). Login = project (game) name, case-insensitive, no password. Names must be unique per browser tab.

## How it plays
1. **Start game** (landing) -> *Create game*: name, your name, 3 toggles (auto-reveal, late joiners, coffee votes). Others join via the invite link / QR code (`join.html`) or the Join form.
2. Everyone lands in the **waiting room** (`lobby.html`). The first person in is the **host** and presses *Start game*.
3. In `game.html` everyone picks a card; the host reveals (or it auto-reveals), then **Accept**s an estimate (saved on the task) or **Revote**s. When no un-estimated task is left: *Tasks Complete!*.
4. On the board (`board.html`) each task has a **Join vote / Revote** button instead of an effort dropdown.
5. Header: Tutorial, player menu (leave game / log out). Footer: coffee-break poll, Invite Players, Tasks panel.

## Layout
- `db.js`            read/write JSON file (atomic write), `keyOf()`, `backfill()` for old data files
- `server.js`        Express API: login, projects, tasks, notes, presence, and the room (lobby/vote/reveal/revote/accept/coffee)
- `public/index.html` landing - `login.html` create/join - `join.html` invite link - `lobby.html` waiting room - `game.html` voting - `board.html` tasks - `tutorial.html`
- `public/api.js`     fetch helper, per-tab client id, 1s room poller, leave beacon
- `public/js/shell.js` shared header/footer, bottom sheets (Tasks, Invite, Coffee), card/chip components
- `public/css/app.css` design system (Figma tokens, self-hosted Inter in `public/fonts`)
- `public/images/`    Figma exports (`figma/`), icons, landing illustration, tutorial images
- `tests/`            `TodoApiTest.java` (JUnit 5 via Maven: `cd tests && mvn test` - tasks, effort, presence, plus the waiting room / voting / coffee / settings API) and `room-flow.test.js` (`node --test tests/room-flow.test.js`, same server, no Maven needed)

## API (all take `x-project`, `x-user`, `x-client` headers)
Existing: `POST /api/login`, `POST /api/projects`, `GET /api/project` (now also returns `session` + `settings`), `POST/PATCH/DELETE /api/tasks`, `POST /api/presence`, `GET /api/project/effort`, `GET /api/project/completed`, `PUT /api/project/note`.

New (see `docs/LOBBY_AND_GAME_FLOW.md`; host = earliest-joined active participant, computed per request; host-only marked *H*):

| Endpoint | Purpose |
|---|---|
| `GET /api/config` | card list + default settings |
| `POST /api/room/join`, `/leave` | enter / leave the waiting room (leave is sent with `sendBeacon`) |
| `GET /api/room?since=<version>` | whole room state, or `{unchanged:true}`; polled ~1/s, doubles as heartbeat. Other players' cards are only included after reveal |
| `POST /api/room/queue {taskId}` | task to vote on first when the game starts |
| `POST /api/room/start` *H*, `/end` *H* | lobby -> playing, back to lobby |
| `POST /api/tasks/:id/vote {card}` | cast / change your card (409 after reveal) |
| `POST /api/room/reveal` *H*, `/revote` *H*, `/accept {value?}` *H*, `/select {taskId}` *H* | round control |
| `POST /api/room/coffee`, `/coffee/vote {yes}`, `/coffee/close` *H* | coffee-break poll |

Host checks are advisory until real sessions exist (anyone can claim any name) - see API-11 in `TODO.md`.

## Data shape
See the header comment of `db.js` (v3: `settings`, `session`, users' `joinSeq`, tasks' `votes`/`revealed`/`history`).

## Roadmap
`TODO.md` has the checklist (mostly done) and what is left; `design/FRAME_MAP.md` maps each Figma frame to a page.
