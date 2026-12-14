// Shared App Header + App Footer + bottom sheets + small component helpers (DS-7 / DS-8).
// Pages call Shell.mount({ footer: true, room: true }) once; room pages (lobby/game) also call Shell.onRoom(state) on every poll.
(function () {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const icon = (n) => `images/icons/${n}.svg`;
  const sess = () => ({ project: sessionStorage.getItem("project"), user: sessionStorage.getItem("user") });
  const $ = (sel, root = document) => root.querySelector(sel);

  const Shell = { esc, opts: {}, room: null, sheetKey: null };
  window.Shell = Shell;

  // ---------- components (DS-8) ----------
  // Display ids like "PP-3": position in the project's task list.
  Shell.taskNo = (project, task) => "PP-" + (project.tasks.findIndex((t) => t.id === task.id) + 1);

  // Categories on a task ("Categorize" user story). Optional onclick handler name is not used: filtering is done by the board.
  Shell.tagChips = (tags) => (tags && tags.length
    ? `<span class="tags">${tags.map((t) => `<span class="task-tag">${esc(t)}</span>`).join("")}</span>` : "");
  // Parses what people type in a tags box: "hw, chore" -> ["hw", "chore"] (the server normalises again)
  Shell.parseTags = (text) => String(text || "").split(",").map((t) => t.trim()).filter(Boolean);

  Shell.chip = ({ name, you, host, offline, avatar }) =>
    `<span class="chip${you ? " is-you" : ""}${offline ? " is-offline" : ""}"${offline ? ' title="offline"' : ""}>
      <span class="player-avatar" aria-hidden="true">${esc(avatar || "👨🏻")}</span>
      <span class="name">${esc(name)}${you ? " (you)" : ""}</span>
      ${host ? '<span class="tag">host</span>' : ""}
    </span>`;

  Shell.taskBox = (t) => `
    <div class="task-box">
      <div class="tb-label">Task:</div>
      <div class="tb-title">${esc(t.task)}</div>
      ${Shell.tagChips(t.tags)}
      ${t.note ? `<div class="tb-note">${esc(t.note)}</div>` : ""}
      ${t.userStories ? `<details><summary>User stories</summary><p>${esc(t.userStories)}</p></details>` : ""}
    </div>`;

  // face: "down" (not voted, white) | "voted" (dark, face-down) | value (revealed)
  Shell.tableCard = ({ name, you, state, value, avatar }) =>
    `<div class="tcard${you ? " is-you" : ""} ${state === "voted" ? "is-voted" : state === "revealed" ? "is-revealed" : ""}">
       <div class="face" aria-label="${esc(name)}: ${state === "revealed" ? "voted " + value : state === "voted" ? "has voted" : "has not voted"}">${state === "revealed" ? esc(value) : ""}</div>
       <div class="player-avatar" aria-hidden="true">${esc(avatar || "👨🏻")}</div>
       <div class="tname">${esc(name)}${you ? " (you)" : ""}</div></div>`;

  Shell.voteCard = (value, selected, extra = "") => {
  const suits = ["♥", "♠", "♦", "♣"];
  const cards = [0, 1, 2, 3, 5, 8, 13, 21, 40];

  const suit = suits[cards.indexOf(Number(value)) % 4] || "♠";

  const color =
    suit === "♥" || suit === "♦" ? "red" : "black";

  return `
    <button
      type="button"
      class="vote-card ${extra} suit-${color}"
      data-card="${value}"
      aria-label="Estimate ${value}"
      aria-pressed="${selected ? "true" : "false"}">

      <span class="card-corner top" aria-hidden="true">
        ${value}<br>${suit}
      </span>

      <span class="card-value">${value}</span>

      <span class="card-corner bottom" aria-hidden="true">
        ${value}<br>${suit}
      </span>

    </button>`;
};

  Shell.taskItem = (project, t, { href } = {}) => {
    const inner = `<div class="ti-id"><span>${esc(Shell.taskNo(project, t))}</span>${t.effort != null ? `<span class="est">Est. ${esc(t.effort)}</span>` : ""}</div>
      <div class="ti-title">${esc(t.task)}</div>${t.note ? `<div class="ti-note">${esc(t.note)}</div>` : ""}${Shell.tagChips(t.tags)}`;
    return href ? `<a class="task-item" href="${esc(href)}">${inner}</a>` : `<div class="task-item">${inner}</div>`;
  };

  Shell.toast = (msg) => {
    document.querySelectorAll(".toast").forEach((n) => n.remove());
    const el = document.createElement("div");
    el.className = "toast"; el.setAttribute("role", "status"); el.textContent = msg;
    document.body.append(el);
    setTimeout(() => el.remove(), 3500);
  };

  // ---------- header / footer ----------
  Shell.logout = async () => {
    try { await api("/api/room/leave", "POST", { offline: true }); } catch (e) { /* ignore */ }
    sessionStorage.clear();
    location.href = "login.html";
  };
  Shell.leaveGame = async () => {
    try { await api("/api/room/leave", "POST", {}); } catch (e) { /* ignore */ }
    go("board.html");
  };

  function buildHeader() {
    const { user } = sess();
    const h = document.createElement("header");
    h.className = "app-header";
    const tutorialTarget = Shell.opts.room ? ' target="_blank"' : "";   // keep your seat in the room while reading
    h.innerHTML = `<div class="app-header-inner">
      <a class="brand" href="index.html"><img src="images/icons/logo.png" alt=""><span>Deck of<br>Stories</span></a>
      <a class="header-link" href="tutorial.html"${tutorialTarget}>Tutorial</a>
      <div class="player-menu">${user
        ? `<button class="player-btn" type="button" aria-haspopup="true" aria-expanded="false"><span class="player-avatar" aria-hidden="true">${esc(sessionStorage.getItem("avatar") || "👨🏻")}</span><span class="pname">${esc(user)}</span><img class="chev" src="${icon("chevron-down")}" alt=""></button>
           <div class="menu" role="menu" hidden>
             <div class="menu-meta">${esc(sess().project)}</div>
             <a role="menuitem" href="board.html">Tasks board</a>
             ${Shell.opts.room ? '<button role="menuitem" type="button" data-act="leave">Leave game</button>' : ""}
             <button role="menuitem" type="button" data-act="logout">Log out</button>
           </div>`
        : `<a class="header-link" href="login.html">Sign in</a>`}</div></div>`;
    document.body.prepend(h);
    const btn = $(".player-btn", h), menu = $(".menu", h);
    if (btn) {
      const close = () => { menu.hidden = true; btn.setAttribute("aria-expanded", "false"); };
      btn.onclick = (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; btn.setAttribute("aria-expanded", String(!menu.hidden)); };
      document.addEventListener("click", (e) => { if (!menu.contains(e.target)) close(); });
      document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
      menu.addEventListener("click", (e) => {
        const act = e.target.dataset && e.target.dataset.act;
        if (act === "logout") Shell.logout();
        if (act === "leave") Shell.leaveGame();
      });
    }
  }

  function buildFooter() {
    document.body.classList.add("has-footer");
    const f = document.createElement("footer");
    f.className = "app-footer";
    f.innerHTML = `<div class="app-footer-inner">
      <button class="foot-cell foot-coffee" type="button" aria-label="Coffee break"${Shell.opts.room ? "" : ' disabled title="Coffee breaks happen inside a game"'}><img src="${icon("coffee")}" alt=""> Coffee Break</button>
      <button class="foot-cell foot-invite" type="button">Invite Players</button>
      <button class="foot-cell foot-tasks" type="button">Tasks <img src="${icon("tasks-list")}" alt=""></button></div>`;
    document.body.append(f);
    const layer = document.createElement("div");
    layer.className = "sheet-layer";
    document.body.append(layer);
    $(".foot-coffee", f).onclick = () => Shell.toggleSheet("coffee");
    $(".foot-invite", f).onclick = () => Shell.toggleSheet("invite");
    $(".foot-tasks", f).onclick = () => (Shell.opts.onTasks ? Shell.opts.onTasks() : Shell.toggleSheet("tasks"));
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") Shell.closeSheet(); });
  }

  Shell.mount = (opts = {}) => {
    Shell.opts = opts;
    buildHeader();
    if (opts.footer) buildFooter();
  };

  // ---------- sheets ----------
  const sheetRenderers = {};
  function markFooter() {
    const map = { coffee: ".foot-coffee", invite: ".foot-invite", tasks: ".foot-tasks" };
    for (const [k, sel] of Object.entries(map)) {
      const el = $(sel);
      if (!el) continue;
      const coffeeOpen = k === "coffee" && Shell.room && Shell.room.coffee && !Shell.room.coffee.closed;   // Figma: coffee cell stays gray while a poll is open
      el.classList.toggle("is-active", Shell.sheetKey === k || coffeeOpen);
    }
  }
  Shell.closeSheet = () => {
    const layer = $(".sheet-layer");
    if (layer) layer.innerHTML = "";
    clearInterval(Shell._sheetTimer);
    Shell.sheetKey = null;
    markFooter();
  };
  Shell.toggleSheet = (key) => (Shell.sheetKey === key ? Shell.closeSheet() : Shell.openSheet(key));
  Shell.openSheet = (key) => {
    const layer = $(".sheet-layer");
    if (!layer) return;
    Shell.closeSheet();
    Shell.sheetKey = key;
    layer.innerHTML = `<section class="sheet" role="dialog" aria-label="${key}"><button class="sheet-close" type="button" aria-label="Close"><img src="${icon("close")}" alt=""></button><div class="sheet-body"></div></section>`;
    $(".sheet-close", layer).onclick = Shell.closeSheet;
    markFooter();
    sheetRenderers[key](true);
    if (key === "tasks") Shell._sheetTimer = setInterval(() => sheetRenderers.tasks(false), 5000);
  };
  const body = () => $(".sheet-body");
  const typing = () => { const b = body(); return b && b.contains(document.activeElement) && /INPUT|TEXTAREA/.test(document.activeElement.tagName); };

  // --- Tasks (frame 10) ---
  sheetRenderers.tasks = async (first) => {
    if (!first && typing()) return;
    let project;
    try { project = await api("/api/project"); } catch (e) { return; }
    const b = body(); if (!b || Shell.sheetKey !== "tasks") return;
    const open = project.tasks.filter((t) => t.status !== "done");
    const done = project.tasks.filter((t) => t.status === "done");
    const keepForm = b.querySelector("#sheetAdd") && !b.querySelector("#sheetAdd").hidden;
    b.innerHTML = `
      <div class="sheet-head"><h2>Tasks | ${project.tasks.length}</h2><button class="btn btn-secondary" id="sheetAddBtn" type="button">Add task</button></div>
      <form id="sheetAdd" class="card" ${keepForm ? "" : "hidden"}>
        <label class="field"><span class="label small">Task</span><input class="input" id="saTask" required></label>
        <label class="field"><span class="label small">Note (optional)</span><input class="input" id="saNote"></label>
        <label class="field"><span class="label small">Tags (optional, comma separated)</span><input class="input" id="saTags" placeholder="e.g. hw, chore, work"></label>
        <button class="btn btn-primary btn-small" type="submit">Add</button> <span class="form-error" id="saErr" role="alert"></span>
      </form>
      <div class="cols">
        <div><h3 class="col-title">In progress</h3><div class="items">${open.map((t) => Shell.taskItem(project, t, { href: "board.html#task=" + encodeURIComponent(t.id) })).join("") || '<p class="muted small">Nothing in progress - add a task.</p>'}</div></div>
        <div><h3 class="col-title">Completed</h3><div class="items">${done.map((t) => Shell.taskItem(project, t, { href: "board.html#task=" + encodeURIComponent(t.id) })).join("") || '<p class="muted small">Nothing completed yet.</p>'}</div></div>
      </div>
      <p class="small" style="margin-top:20px"><a href="board.html">Open the full board</a></p>`;
    const form = $("#sheetAdd", b);
    $("#sheetAddBtn", b).onclick = () => { form.hidden = !form.hidden; if (!form.hidden) $("#saTask", b).focus(); };
    form.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api("/api/tasks", "POST", { task: $("#saTask", b).value, note: $("#saNote", b).value, tags: Shell.parseTags($("#saTags", b).value) });
        Shell.toast("Task added");
        if (Shell.opts.onTasksChanged) Shell.opts.onTasksChanged();
        sheetRenderers.tasks(true);
      } catch (err) { $("#saErr", b).textContent = err.message; }
    };
  };

  // --- Invite (frame 03): link + QR + who is in the room ---
  // API-11: for a password-protected game the link carries the invite code, so invited people don't need the password
  Shell.inviteLink = () => {
    const code = sessionStorage.getItem("token");
    return `${location.origin}/join.html?project=${encodeURIComponent(sess().project || "")}${code ? "&code=" + encodeURIComponent(code) : ""}`;
  };
  function loadQr() {
    return new Promise((resolve) => {
      if (window.qrcode) return resolve();
      const s = document.createElement("script");
      s.src = "js/vendor/qrcode.js"; s.onload = resolve; s.onerror = resolve;
      document.head.append(s);
    });
  }
  sheetRenderers.invite = async (first) => {
    const b = body(); if (!b) return;
    const link = Shell.inviteLink();
    if (first) {
      b.innerHTML = `
        <h2>Invite players</h2>
        <label class="field"><span class="label small">Invite link</span><span class="row-input"><input class="input" id="invLink" readonly value="${esc(link)}"><button class="btn btn-secondary" type="button" data-copy="invLink">Copy link</button></span></label>
        <label class="field"><span class="label small">Game name (to join from the Join screen)</span><span class="row-input"><input class="input" id="invName" readonly value="${esc(sess().project)}"><button class="btn btn-secondary" type="button" data-copy="invName">Copy name</button></span></label>
        ${sessionStorage.getItem("token") ? '<p class="notice small">This game has a password. The invite link includes an invite code, so whoever has the link can join without it - share it only with your team. People using the Join screen need the password.</p>' : ""}
        <h3>People with access:</h3><div id="invPeople" class="chips"></div>
        <h3 style="margin-top:20px">QR Code</h3><div id="invQr" aria-label="QR code for the invite link"></div>`;
      b.querySelectorAll("[data-copy]").forEach((btn) => btn.onclick = async () => {
        const el = $("#" + btn.dataset.copy, b);
        el.select();
        try { await navigator.clipboard.writeText(el.value); } catch (e) { document.execCommand("copy"); }
        Shell.toast("Copied");
      });
      await loadQr();
      if (window.qrcode) {
        const qr = qrcode(0, "M"); qr.addData(link); qr.make();
        $("#invQr", b).innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
        const svg = $("#invQr svg", b); if (svg) { svg.style.width = "168px"; svg.style.height = "168px"; }
      }
      if (!Shell.room) { try { Shell.room = await api("/api/room"); } catch (e) { /* ignore */ } }
    }
    const room = Shell.room, people = $("#invPeople", b);
    if (people) people.innerHTML = room && room.participants.length
      ? room.participants.map((p) => Shell.chip({ name: p.name, you: p.isYou, host: p.isHost, avatar: p.avatar })).join("")
      : '<span class="muted small">Nobody is in the room yet.</span>';
  };

  // --- Coffee break (frames 11 / 12) ---
  sheetRenderers.coffee = (first) => {
    const b = body(); if (!b) return;
    const room = Shell.room, c = room && room.coffee;
    if (room && !room.settings.coffee) { b.innerHTML = '<h2>Coffee break</h2><p class="muted">Coffee break votes are turned off for this game.</p>'; return; }
    if (!c) {
      b.innerHTML = `<div class="outline-box"><h2>Coffee Break?</h2><p class="muted">Ask everyone in the room to vote on taking a short break.</p>
        <div class="btn-row"><button class="btn btn-primary" id="cfAsk">Ask the group</button><button class="btn btn-secondary" id="cfNo">Cancel</button></div></div>`;
      $("#cfAsk", b).onclick = async () => { try { await api("/api/room/coffee", "POST"); if (Shell.opts.refreshRoom) Shell.opts.refreshRoom(); } catch (e) { Shell.toast(e.message); } };
      $("#cfNo", b).onclick = Shell.closeSheet;
    } else if (!c.closed) {
      b.innerHTML = `<div class="outline-box"><h2>Coffee Break?</h2><p class="muted small">Asked by ${esc(c.openedBy)}</p>
        <div class="btn-row"><button class="btn ${c.myVote === true ? "btn-primary" : "btn-secondary"}" id="cfYes" aria-pressed="${c.myVote === true}">Yes</button><button class="btn ${c.myVote === false ? "btn-primary" : "btn-secondary"}" id="cfNo" aria-pressed="${c.myVote === false}">No</button></div></div>
        <p class="center muted">${c.voted} out of ${c.total} votes so far</p>
        ${room.me.isHost ? '<p class="center"><button class="btn-link" id="cfCancel">Cancel this vote</button></p>' : ""}`;
      const vote = (yes) => async () => { try { await api("/api/room/coffee/vote", "POST", { yes }); if (Shell.opts.refreshRoom) Shell.opts.refreshRoom(); } catch (e) { Shell.toast(e.message); } };
      $("#cfYes", b).onclick = vote(true); $("#cfNo", b).onclick = vote(false);
      const cancel = $("#cfCancel", b); if (cancel) cancel.onclick = async () => { await api("/api/room/coffee/close", "POST"); if (Shell.opts.refreshRoom) Shell.opts.refreshRoom(); };
    } else {
      b.innerHTML = `<h2>Coffee Break Results</h2>
        <div class="hbar"><span>Yes</span><span class="track"><i style="width:${c.yesPct}%"></i></span><span class="pct">${c.yesPct}%</span></div>
        <div class="hbar"><span>No</span><span class="track"><i style="width:${c.noPct}%"></i></span><span class="pct">${c.noPct}%</span></div>
        <p class="center muted">${c.votes} vote${c.votes === 1 ? "" : "s"}</p>
        <p class="center">${c.majority === "yes" ? "The group votes <b>yes</b> - time for a coffee break! \u2615" : c.majority === "no" ? "The group votes <b>no</b> - keep going." : "It's a tie."}</p>
        <div class="btn-row"><button class="btn btn-primary" id="cfOk">OK</button>${room.me.isHost ? '<button class="btn btn-secondary" id="cfClear">Clear for everyone</button>' : ""}</div>`;
      $("#cfOk", b).onclick = () => { sessionStorage.setItem("coffeeSeen", String(c.id)); Shell.closeSheet(); };
      const clr = $("#cfClear", b); if (clr) clr.onclick = async () => { await api("/api/room/coffee/close", "POST"); if (Shell.opts.refreshRoom) Shell.opts.refreshRoom(); Shell.closeSheet(); };
    }
  };

  // Room pages feed every state change in here: keeps the invite list / coffee poll live and
  // pops the coffee sheet when somebody asks for a break (or the results are in).
  let askedId = null, resultId = null;
  Shell.onRoom = (state) => {
    const hadCoffee = !!(Shell.room && Shell.room.coffee);
    Shell.room = state;
    const coffeeBtn = $(".foot-coffee");
    if (coffeeBtn) coffeeBtn.hidden = !state.settings.coffee;
    const c = state.coffee;
    if (c && !c.closed && c.myVote === null && askedId !== c.id && state.me.joined) { askedId = c.id; Shell.openSheet("coffee"); }
    else if (c && c.closed && resultId !== c.id && sessionStorage.getItem("coffeeSeen") !== String(c.id) && state.me.joined) { resultId = c.id; Shell.openSheet("coffee"); }
    else if (Shell.sheetKey === "coffee" || Shell.sheetKey === "invite") sheetRenderers[Shell.sheetKey](false);
    if (!c && hadCoffee && Shell.sheetKey === "coffee") Shell.closeSheet();   // the host cleared the poll
    markFooter();
  };
})();
