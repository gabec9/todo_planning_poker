# Manual two-browser test checklist (TEST-6)

Use this before a demo or after changing anything in the waiting room, voting or sync code.
The automated tests (`node --test tests/room-flow.test.js`, `cd tests && mvn test`) cover the API;
this checklist covers what only a person clicking in two browsers can see.

## Setup

1. `cd GroupProject && npm install && npm start` - one server, http://localhost:3000.
2. Open **two separate browser sessions** that do not share `sessionStorage`:
   - two browser profiles (Chrome: profile menu -> *Add*), or
   - one normal window + one private/incognito window, or
   - two different browsers (Chrome + Firefox).

   Two tabs in the same window also work (each tab gets its own client id), but separate profiles are closer to
   two real people. **Do not** start a second server with `PORT=3001 npm start` to "be" the second player: that is
   a separate server with its own `data.json`, so the two players would never see each other (DOC-2).
3. Call them **A (host)** and **B (guest)**. Tick each box as you go.

## 1. Create, invite, join

- [ ] A: landing page -> **Start game** -> *Create game*. Game name `Demo 1`, your name `Alice`, set a password `pw123`. Leave the 3 toggles on. -> lands in the **waiting room**, shows "1 player waiting", Alice chip has the *host* tag, **Start game** button is visible.
- [ ] A: footer **Invite Players** -> sheet shows the invite link (it contains `&code=...` because the game has a password), a **QR code**, the password notice and Alice under *People with access*. **Copy link** shows a "Copied" toast.
- [ ] B: open the copied link -> *Join game* says "You've been invited to "Demo 1"" and asks only for a name (no password, thanks to the invite code). Enter `Bob` -> waiting room.
- [ ] Both: within ~1 second both see "2 players waiting" with Alice (host) and Bob. B sees "Waiting for Alice to start the game..." and **no** Start button.
- [ ] B (second tab or third browser): open the *Join an existing game* form on `login.html`, game `Demo 1`, name `Bob` -> error "The name "Bob" is already in use". With name `Cara` and no password -> "This game needs a password"; with `wrongpw` -> "Wrong password or invite code"; with `pw123` -> works. Close that tab afterwards.

## 2. Tasks + tags

- [ ] A: footer **Tasks** -> *Add task* -> `Login page`, tags `work, frontend` -> toast "Task added"; it appears under *In progress* with the two tag chips. Add `Essay draft` with tags `hw`.
- [ ] A: the waiting room now says "2 tasks to estimate" and **Start game** is enabled.

## 3. Voting round

- [ ] A: **Start game** -> **both** browsers switch to the game page ("Pick your card!") within ~1 second, on task `Login page` (tag chips under the title).
- [ ] B: click card **5** -> it rises with the marker; on A's screen Bob's table card turns dark (voted) but shows **no number**.
- [ ] B: change to **8** -> still hidden on A's screen. "1 of 2 voted".
- [ ] A: click **3** -> auto-reveal: both see the results (bars for 3 and 8, **Average 5.5**, "50% agree"), all table cards face up with values.
- [ ] B: the card row is gone after the reveal (votes are locked) and B sees "Waiting for Alice to accept an estimate or call a revote...". Only A sees the final-estimate picker.
- [ ] A: **Revote** -> "Revote?" -> **Yes, revote** -> both back to "Pick your card!", round 2, nobody voted.
- [ ] Both pick **5** -> results, Average 5. A: final-estimate row has 5 preselected -> **Accept 5** -> both move to `Essay draft`.

## 4. Coffee break

- [ ] B: footer coffee cup -> **Ask the group** -> A gets the "Coffee Break?" sheet automatically, "0 out of 2 votes so far" (B's own vote not cast yet).
- [ ] A: **Yes**, B: **No** -> both see the results sheet: Yes 50% / No 50%, "It's a tie." A (host) also sees **Clear for everyone**.

## 5. Finish + board

- [ ] Both vote 2 on `Essay draft`, A accepts -> **Tasks Complete!** on both screens with *View summary / Back to board / New game*. B's *New game* is disabled (host only).
- [ ] A: **Back to board** -> both tasks show "Estimate: 5" / "Estimate: 2" and a **Revote** button (not "Join vote"). Tag filter row shows `All frontend hw work`; clicking `hw` shows only `Essay draft`.
- [ ] Revote buttons are **enabled** right away, even while B is still on the *Tasks Complete!* screen. (Press one only if you want to try it: it reopens the waiting room with that task first and moves B there too.)
- [ ] While a game is running and somebody else is host, **Revote** on a *different* task is greyed out with the tooltip "Only <host> (the host) can switch the vote...". Revote on the task being voted on, and **Join vote**, stay enabled.
- [ ] A: open `Login page` (click the title) -> detail panel; change tags to `work` and **Save** -> the chip list updates. **Done** is disabled with "Assign this task first"; click **Take**, then **Done** works and the task moves to *Completed*.
- [ ] Effort summary: Alice 1 task / 5 total / 5 done; Unassigned row; totals row.

## 6. Presence, host hand-over, refresh

- [ ] A and B: open `game.html` (or `lobby.html` - while the game is *finished* it forwards to the end screen). A: **New game** -> both land in the waiting room.
- [ ] B: **reload** the page -> B keeps their seat (still listed, host still Alice).
- [ ] A: **close** the tab -> within ~15 seconds B's screen shows Bob as **host** with the Start game button.
- [ ] B: board page -> presence chips show Bob online and **Alice greyed out** (offline).
- [ ] A: reopen `http://localhost:3000`, *Resume game* is disabled (closed tab = no session); sign in again via the invite link -> Alice is back, now **behind** Bob in the line (Bob stays host).

## 7. Settings off

- [ ] Create a second game with all three toggles **off**. Start a game with one player, then try to join from the other browser -> "This game has already started and doesn't allow late joiners".
- [ ] In that game everyone voting does **not** flip the cards; only the host's **Reveal cards** does. The coffee cup is hidden.

## 8. Fallback sync

- [ ] In one browser run `sessionStorage.setItem("noSse", "1")` in the dev-tools console and reload: the page polls `/api/room` once a second instead of using `/api/events` (visible in the Network tab), and everything above still updates within ~1 second.

If any box fails, note the step, both browsers' screens and any console errors, and check `data.json` for the room's `session`.
