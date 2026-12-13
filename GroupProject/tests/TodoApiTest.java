import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Tests for the Planning Poker server: tasks, effort, presence, the waiting room / voting / coffee API,
 * tags (categories), server-side filters, game passwords + invite codes (API-11) and the event stream (RT-2).
 *
 * The server is Node/Express, so each test starts a throwaway copy of it (own data.json,
 * random port) and calls the REST API over HTTP. Your real data.json is never touched.
 * Requires: node on the PATH, and `npm install` already run in GroupProject.
 */
class TodoApiTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Path APP_DIR = Path.of(System.getProperty("app.dir", "..")).toAbsolutePath().normalize();

    private final HttpClient http = HttpClient.newHttpClient();
    private Path tmp;
    private Process server;
    private int port;

    // ---------- setup / teardown ----------

    /** Seed data: project "demo" with a mix of tasks (see tests below for how they are used). */
    private static String seedJson() {
        String old = Instant.now().minusSeconds(300).toString();
        String now = Instant.now().toString();
        return """
        { "projects": { "demo": { "name": "Demo", "note": "",
          "users": { "stale": { "lastSeen": "%s" }, "fresh": { "lastSeen": "%s" } },
          "tasks": [
            { "id": "a", "task": "A", "note": "", "assignee": "bob",  "effort": 5,    "status": "done", "completedAt": "2026-01-01T00:00:00.000Z", "tags": ["work"] },
            { "id": "b", "task": "B", "note": "", "assignee": "bob",  "effort": 3,    "status": "todo", "completedAt": null, "tags": ["hw", "work"] },
            { "id": "c", "task": "C", "note": "", "assignee": "alice","effort": 8,    "status": "done", "completedAt": "2026-02-01T00:00:00.000Z" },
            { "id": "d", "task": "D", "note": "", "assignee": null,   "effort": 2,    "status": "todo", "completedAt": null },
            { "id": "e", "task": "E", "note": "", "assignee": "alice","effort": null, "status": "todo", "completedAt": null },
            { "id": "v", "task": "Hidden", "note": "", "assignee": null, "votes": { "bob": 5 }, "revealed": false },
            { "id": "r", "task": "Shown",  "note": "", "assignee": null, "votes": { "bob": 8 }, "revealed": true }
          ] } } }
        """.formatted(old, now);
    }

    @BeforeEach
    void startServer() throws Exception {
        tmp = Files.createTempDirectory("pp-test");
        Files.copy(APP_DIR.resolve("server.js"), tmp.resolve("server.js"));
        Files.copy(APP_DIR.resolve("db.js"), tmp.resolve("db.js"));
        Files.copy(APP_DIR.resolve("package.json"), tmp.resolve("package.json"));
        Files.createSymbolicLink(tmp.resolve("node_modules"), APP_DIR.resolve("node_modules"));
        Files.writeString(tmp.resolve("data.json"), seedJson());

        try (ServerSocket s = new ServerSocket(0)) { port = s.getLocalPort(); }
        ProcessBuilder pb = new ProcessBuilder("node", "server.js")
                .directory(tmp.toFile())
                .redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.DISCARD);
        pb.environment().put("PORT", String.valueOf(port));
        server = pb.start();
        waitForServer();
    }

    @AfterEach
    void stopServer() throws IOException {
        if (server != null) server.destroy();
        if (tmp != null) {
            try (var paths = Files.walk(tmp)) {
                paths.sorted(java.util.Comparator.reverseOrder()).forEach(p -> p.toFile().delete());
            }
        }
    }

    private void waitForServer() throws Exception {
        for (int i = 0; i < 100; i++) {
            try (var s = new java.net.Socket("localhost", port)) { return; }
            catch (IOException e) { Thread.sleep(100); }
        }
        fail("Node server did not start on port " + port);
    }

    // ---------- tiny HTTP helpers ----------

    private record Resp(int status, JsonNode body) {}

    private Resp call(String method, String path, String user, String jsonBody) throws Exception {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create("http://localhost:" + port + path))
                .header("Content-Type", "application/json")
                .header("x-project", "Demo");               // case-insensitive project login
        if (user != null) b.header("x-user", user);
        b.method(method, jsonBody == null
                ? HttpRequest.BodyPublishers.noBody()
                : HttpRequest.BodyPublishers.ofString(jsonBody));
        HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
        return new Resp(r.statusCode(), JSON.readTree(r.body()));
    }

    private JsonNode task(JsonNode tasks, String id) {
        for (JsonNode t : tasks) if (id.equals(t.get("id").asText())) return t;
        return null;
    }

    private List<String> names(JsonNode arr) {
        List<String> out = new ArrayList<>();
        arr.forEach(n -> out.add(n.asText()));
        return out;
    }

    // ---------- Effort summary: GET /api/project/effort ----------

    @Test
    void effortSummary_sumsEffortPerAssignee() throws Exception {
        JsonNode rows = call("GET", "/api/project/effort", "x", null).body();
        JsonNode bob = rows.get(1);
        assertEquals("bob", bob.get("user").asText());
        assertEquals(8, bob.get("totalEffort").asInt());   // 5 + 3
        assertEquals(2, bob.get("taskCount").asInt());
        assertEquals(5, bob.get("doneEffort").asInt());    // only task A is done
    }

    @Test
    void effortSummary_skipsNullEffort_andPutsUnassignedLast() throws Exception {
        JsonNode rows = call("GET", "/api/project/effort", "x", null).body();
        // alice has E (null effort, skipped) and C (8) -> taskCount 1
        assertEquals("alice", rows.get(0).get("user").asText());
        assertEquals(1, rows.get(0).get("taskCount").asInt());
        // Unassigned row is last
        JsonNode last = rows.get(rows.size() - 1);
        assertEquals("Unassigned", last.get("user").asText());
        assertEquals(2, last.get("totalEffort").asInt());
    }

    // ---------- Completed tasks: GET /api/project/completed ----------

    @Test
    void completed_returnsOnlyDoneTasks_newestFirst() throws Exception {
        JsonNode done = call("GET", "/api/project/completed", "x", null).body();
        assertEquals(2, done.size());
        assertEquals("c", done.get(0).get("id").asText());  // 2026-02-01 is newer
        assertEquals("a", done.get(1).get("id").asText());
    }

    // ---------- Delete: DELETE /api/tasks/:id ----------

    @Test
    void deleteTask_removesIt() throws Exception {
        Resp del = call("DELETE", "/api/tasks/b", "x", null);
        assertEquals(200, del.status());
        assertEquals("b", del.body().get("id").asText());
        JsonNode tasks = call("GET", "/api/project", "x", null).body().get("tasks");
        assertNull(task(tasks, "b"));
        assertNotNull(task(tasks, "a"));   // other tasks untouched
    }

    @Test
    void deleteTask_unknownId_returns404() throws Exception {
        assertEquals(404, call("DELETE", "/api/tasks/nope", "x", null).status());
    }

    // ---------- Presence: POST /api/presence ----------

    @Test
    void presence_requiresUserName() throws Exception {
        assertEquals(400, call("POST", "/api/presence", null, null).status());
    }

    @Test
    void presence_recordsLastSeen() throws Exception {
        Resp r = call("POST", "/api/presence", "carol", null);
        assertEquals(200, r.status());
        assertDoesNotThrow(() -> Instant.parse(r.body().get("lastSeen").asText()));
    }

    @Test
    void online_listsRecentUsers_notStaleOnes_andAlwaysIncludesRequester() throws Exception {
        JsonNode online = call("GET", "/api/project", "dave", null).body().get("online");
        List<String> names = names(online);
        assertTrue(names.contains("fresh"));
        assertFalse(names.contains("stale"));      // lastSeen 5 minutes ago
        assertTrue(names.contains("dave"));        // requester always shown
    }

    @Test
    void votes_areHiddenUntilRevealed() throws Exception {
        JsonNode tasks = call("GET", "/api/project", "bob", null).body().get("tasks");
        JsonNode hidden = task(tasks, "v");
        assertFalse(hidden.has("votes"));
        assertEquals(5, hidden.get("myVote").asInt());
        assertEquals("bob", hidden.get("votedBy").get(0).asText());
        assertTrue(task(tasks, "r").has("votes"));
    }

    // ---------- Formerly @Disabled TODO tests - these features are built now ----------

    @Test
    void createTask_hasSchemaV2Defaults() throws Exception {
        JsonNode t = call("POST", "/api/tasks", "x", "{\"task\":\"New\"}").body();
        assertTrue(t.get("effort").isNull());
        assertEquals("", t.get("userStories").asText());
        assertEquals("todo", t.get("status").asText());
        assertTrue(t.get("completedAt").isNull());
    }

    @Test
    void patchTask_acceptsFibonacciEffort() throws Exception {
        assertEquals(5, call("PATCH", "/api/tasks/b", "x", "{\"effort\":5}").body().get("effort").asInt());
    }

    @Test
    void patchTask_rejectsNonFibonacciEffort() throws Exception {
        assertEquals(400, call("PATCH", "/api/tasks/b", "x", "{\"effort\":4}").status());
    }

    @Test
    void patchTask_acceptsUserStories() throws Exception {
        JsonNode t = call("PATCH", "/api/tasks/b", "x", "{\"userStories\":\"As a user...\"}").body();
        assertEquals("As a user...", t.get("userStories").asText());
    }

    @Test
    void patchTask_markDone_setsCompletedAt() throws Exception {
        JsonNode t = call("PATCH", "/api/tasks/b", "x", "{\"status\":\"done\"}").body();
        assertEquals("done", t.get("status").asText());
        assertDoesNotThrow(() -> Instant.parse(t.get("completedAt").asText()));
    }

    @Test
    void patchTask_reopen_clearsCompletedAt() throws Exception {
        JsonNode t = call("PATCH", "/api/tasks/a", "x", "{\"status\":\"todo\"}").body();
        assertEquals("todo", t.get("status").asText());
        assertTrue(t.get("completedAt").isNull());
    }
    // ======================================================================
    // Waiting room, voting, coffee break (the lobby/game API)
    //
    // The browser sends three headers: x-project, x-user and x-client (a random id per tab).
    // These tests use as(...) to send all three. Each test gets a fresh server + the seed data above,
    // where tasks "e", "v" and "r" are the un-estimated ones (in that order). Players "ann", "ben",
    // ... use the client id "<name>-tab".
    // ======================================================================

    private Resp as(String project, String user, String client, String method, String path, String jsonBody) throws Exception {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create("http://localhost:" + port + path))
                .header("Content-Type", "application/json")
                .header("x-project", project);
        if (user != null) b.header("x-user", user);
        if (client != null) b.header("x-client", client);
        b.method(method, jsonBody == null
                ? HttpRequest.BodyPublishers.noBody()
                : HttpRequest.BodyPublishers.ofString(jsonBody));
        HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
        return new Resp(r.statusCode(), JSON.readTree(r.body()));
    }

    /** A request to the seeded "Demo" project as <user> (client id "<user>-tab"). */
    private Resp demo(String user, String method, String path, String jsonBody) throws Exception {
        return as("Demo", user, user + "-tab", method, path, jsonBody);
    }

    /** A request to the "Strict" project (auto-reveal, late joiners and coffee all OFF) created by strictGame(). */
    private Resp strict(String user, String method, String path, String jsonBody) throws Exception {
        return as("Strict", user, user + "-tab", method, path, jsonBody);
    }

    private Resp join(String user) throws Exception { return demo(user, "POST", "/api/room/join", "{}"); }

    private JsonNode room(String user) throws Exception { return demo(user, "GET", "/api/room", null).body(); }

    private Resp vote(String user, String taskId, int card) throws Exception {
        return demo(user, "POST", "/api/tasks/" + taskId + "/vote", "{\"card\":" + card + "}");
    }

    /** ann (host) and ben are in the waiting room and ann has started the game: it is voting on task "e". */
    private void startDemoGame() throws Exception {
        join("ann");
        join("ben");
        assertEquals(200, demo("ann", "POST", "/api/room/start", "{}").status());
    }

    /** Project "Strict": no auto-reveal, no late joiners, no coffee. ann (host) + ben joined and started, one task "Only task". */
    private String strictGame() throws Exception {
        Resp created = as("Strict", null, null, "POST", "/api/projects",
                "{\"name\":\"Strict\",\"settings\":{\"autoReveal\":false,\"lateJoiners\":false,\"coffee\":false}}");
        assertEquals(201, created.status());
        String id = strict("ann", "POST", "/api/tasks", "{\"task\":\"Only task\"}").body().get("id").asText();
        assertEquals(200, strict("ann", "POST", "/api/room/join", "{}").status());
        assertEquals(200, strict("ben", "POST", "/api/room/join", "{}").status());
        assertEquals(200, strict("ann", "POST", "/api/room/start", "{}").status());
        return id;
    }

    // ---------- config + project settings ----------

    @Test
    void config_returnsTheNineCards() throws Exception {
        JsonNode cards = call("GET", "/api/config", null, null).body().get("cards");
        assertEquals(9, cards.size());
        assertEquals(0, cards.get(0).asInt());
        assertEquals(40, cards.get(8).asInt());
    }

    @Test
    void createProject_defaultsAllSettingsOn() throws Exception {
        Resp r = as("Demo", null, null, "POST", "/api/projects", "{\"name\":\"Fresh\"}");
        assertEquals(201, r.status());
        assertTrue(r.body().get("settings").get("autoReveal").asBoolean());
        assertTrue(r.body().get("settings").get("lateJoiners").asBoolean());
        assertTrue(r.body().get("settings").get("coffee").asBoolean());
    }

    @Test
    void createProject_storesTheCreateGameToggles() throws Exception {
        Resp r = as("Demo", null, null, "POST", "/api/projects",
                "{\"name\":\"Quiet\",\"settings\":{\"autoReveal\":false,\"coffee\":false,\"bogus\":true}}");
        assertEquals(201, r.status());
        assertFalse(r.body().get("settings").get("autoReveal").asBoolean());
        assertTrue(r.body().get("settings").get("lateJoiners").asBoolean());   // not given -> default
        assertFalse(r.body().get("settings").get("coffee").asBoolean());
        assertNull(r.body().get("settings").get("bogus"));                      // unknown keys are dropped
    }

    // ---------- login / names ----------

    @Test
    void login_requiresADisplayName() throws Exception {
        Resp r = as("Demo", null, null, "POST", "/api/login", "{\"project\":\"Demo\",\"user\":\"   \"}");
        assertEquals(400, r.status());
    }

    @Test
    void login_rejectsANameThatAnotherTabIsUsing_butNotTheSameTab() throws Exception {
        join("dup");                                                            // client id "dup-tab"
        Resp otherTab = as("Demo", null, null, "POST", "/api/login",
                "{\"project\":\"Demo\",\"user\":\"dup\",\"client\":\"some-other-tab\"}");
        assertEquals(409, otherTab.status());
        Resp sameTab = as("Demo", null, null, "POST", "/api/login",
                "{\"project\":\"Demo\",\"user\":\"dup\",\"client\":\"dup-tab\"}");
        assertEquals(200, sameTab.status());
    }

    @Test
    void presenceAndJoin_rejectANameInUseByAnotherTab() throws Exception {
        assertEquals(200, as("Demo", "pat", "T1", "POST", "/api/presence", null).status());
        assertEquals(409, as("Demo", "pat", "T2", "POST", "/api/presence", null).status());
        assertEquals(409, as("Demo", "pat", "T2", "POST", "/api/room/join", "{}").status());
    }

    // ---------- waiting room: join, host, leave ----------

    @Test
    void join_firstPersonIsHost_secondIsNot() throws Exception {
        assertTrue(join("ann").body().get("isHost").asBoolean());
        assertFalse(join("ben").body().get("isHost").asBoolean());

        JsonNode state = room("ben");
        assertEquals("lobby", state.get("status").asText());
        assertEquals("ann", state.get("host").asText());
        assertEquals(2, state.get("participants").size());
        assertFalse(state.get("me").get("isHost").asBoolean());
        assertTrue(room("ann").get("me").get("isHost").asBoolean());
    }

    @Test
    void join_isIdempotent_andKeepsTheSamePlaceInLine() throws Exception {
        int first = join("ann").body().get("joinSeq").asInt();
        join("ben");
        assertEquals(first, join("ann").body().get("joinSeq").asInt());         // e.g. a page refresh
        assertEquals(2, room("ann").get("participants").size());
    }

    @Test
    void leave_nextJoinerBecomesHost_andRejoiningQuicklyWinsTheSeatBack() throws Exception {
        join("ann");
        join("ben");
        assertEquals(200, demo("ann", "POST", "/api/room/leave", "{}").status());
        assertEquals("ben", room("ben").get("host").asText());

        join("ann");                                                           // back within the grace period
        assertEquals("ann", room("ben").get("host").asText());
    }

    @Test
    void roomSince_answersUnchangedUntilSomethingHappens() throws Exception {
        join("ann");
        int version = room("ann").get("version").asInt();

        JsonNode same = demo("ann", "GET", "/api/room?since=" + version, null).body();
        assertTrue(same.get("unchanged").asBoolean());
        assertNull(same.get("participants"));

        join("ben");                                                           // somebody arrives -> version moves
        JsonNode changed = demo("ann", "GET", "/api/room?since=" + version, null).body();
        assertNull(changed.get("unchanged"));
        assertEquals(2, changed.get("participants").size());
    }

    @Test
    void projectSummary_includesTheSession_andNeverLeaksClientIds() throws Exception {
        join("ann");
        JsonNode project = demo("ann", "GET", "/api/project", null).body();
        JsonNode session = project.get("session");
        assertEquals("lobby", session.get("status").asText());
        assertEquals("ann", session.get("host").asText());
        assertTrue(session.get("isHost").asBoolean());
        assertTrue(session.get("joined").asBoolean());
        assertFalse(project.get("users").get("ann").has("clientId"));
        assertTrue(project.get("settings").get("autoReveal").asBoolean());
    }

    // ---------- starting the game ----------

    @Test
    void start_isHostOnly() throws Exception {
        join("ann");
        join("ben");
        assertEquals(403, demo("ben", "POST", "/api/room/start", "{}").status());
        assertEquals(403, demo("nobody", "POST", "/api/room/start", "{}").status());
    }

    @Test
    void start_picksTheFirstUnestimatedTask_andEveryoneSeesPlaying() throws Exception {
        startDemoGame();
        JsonNode state = room("ben");
        assertEquals("playing", state.get("status").asText());
        assertEquals("e", state.get("currentTask").get("id").asText());        // b, d have estimates; e is the first without
        assertEquals(1, state.get("round").asInt());
        assertEquals(3, state.get("tasksLeft").asInt());                       // e, v, r
        assertEquals(409, demo("ann", "POST", "/api/room/start", "{}").status());   // already running
    }

    @Test
    void start_withNothingToEstimate_returns400WithNoTasksCode() throws Exception {
        as("Demo", null, null, "POST", "/api/projects", "{\"name\":\"Bare\"}");
        assertEquals(200, as("Bare", "zoe", "zoe-tab", "POST", "/api/room/join", "{}").status());
        Resp r = as("Bare", "zoe", "zoe-tab", "POST", "/api/room/start", "{}");
        assertEquals(400, r.status());
        assertEquals("NO_TASKS", r.body().get("code").asText());
    }

    @Test
    void queue_putsThatTaskFirst() throws Exception {
        join("ann");
        assertEquals(404, demo("ann", "POST", "/api/room/queue", "{\"taskId\":\"nope\"}").status());
        assertEquals(400, demo("ann", "POST", "/api/room/queue", "{\"taskId\":\"a\"}").status());   // "a" is done
        assertEquals(200, demo("ann", "POST", "/api/room/queue", "{\"taskId\":\"r\"}").status());
        assertEquals("r", demo("ann", "GET", "/api/project", null).body().get("session").get("queuedTaskId").asText());

        demo("ann", "POST", "/api/room/start", "{}");
        assertEquals("r", room("ann").get("currentTask").get("id").asText());
    }

    // ---------- voting ----------

    @Test
    void vote_hidesEveryonesCardsUntilRevealed() throws Exception {
        startDemoGame();
        assertEquals(200, vote("ann", "e", 5).status());

        JsonNode asBen = room("ben");
        assertFalse(asBen.get("revealed").asBoolean());
        assertNull(asBen.get("votes"));                                        // nobody else's card...
        assertNull(asBen.get("average"));                                      // ...and no results yet
        assertTrue(asBen.get("me").get("vote").isNull());
        assertEquals(1, asBen.get("votedCount").asInt());                      // but you can see THAT ann voted
        assertEquals(5, room("ann").get("me").get("vote").asInt());

        JsonNode e = task(demo("ben", "GET", "/api/project", null).body().get("tasks"), "e");
        assertNull(e.get("votes"));
        assertEquals("ann", e.get("votedBy").get(0).asText());
    }

    @Test
    void vote_lastWriteWinsUntilReveal() throws Exception {
        startDemoGame();
        vote("ann", "e", 3);
        vote("ann", "e", 8);
        assertEquals(8, room("ann").get("me").get("vote").asInt());
    }

    @Test
    void vote_rejectsBadCards_outsiders_andTheWrongTask() throws Exception {
        startDemoGame();
        assertEquals(400, vote("ann", "e", 4).status());                       // not a Fibonacci card
        assertEquals(400, demo("ann", "POST", "/api/tasks/e/vote", "{}").status());
        assertEquals(403, vote("zed", "e", 3).status());                       // never joined the game
        assertEquals(409, vote("ann", "d", 3).status());                       // "d" isn't being voted on
        assertEquals(404, vote("ann", "nope", 3).status());
    }

    @Test
    void autoReveal_whenTheLastPlayerVotes_withResults() throws Exception {
        startDemoGame();
        vote("ann", "e", 5);
        assertFalse(room("ben").get("revealed").asBoolean());
        vote("ben", "e", 8);

        JsonNode state = room("ann");
        assertTrue(state.get("revealed").asBoolean());
        assertEquals(5, state.get("votes").get("ann").asInt());
        assertEquals(8, state.get("votes").get("ben").asInt());
        assertEquals(6.5, state.get("average").asDouble(), 0.001);
        assertEquals(1, state.get("distribution").get("5").asInt());
        assertEquals(1, state.get("distribution").get("8").asInt());
        assertEquals(0, state.get("distribution").get("13").asInt());
        assertEquals(0.5, state.get("agreement").asDouble(), 0.001);
        assertEquals(5, state.get("suggested").asInt());                       // 6.5 is equally far from 5 and 8 -> lower card
    }

    @Test
    void vote_afterReveal_returns409() throws Exception {
        startDemoGame();
        vote("ann", "e", 5);
        vote("ben", "e", 5);
        assertEquals(409, vote("ben", "e", 2).status());
    }

    @Test
    void reveal_isHostOnly_andNeedsAtLeastOneVote() throws Exception {
        startDemoGame();
        assertEquals(403, demo("ben", "POST", "/api/room/reveal", "{}").status());
        assertEquals(400, demo("ann", "POST", "/api/room/reveal", "{}").status());   // nobody voted yet
        vote("ann", "e", 2);
        assertEquals(200, demo("ann", "POST", "/api/room/reveal", "{}").status());   // host can force it
        assertTrue(room("ben").get("revealed").asBoolean());
    }

    @Test
    void autoRevealOff_cardsStayHiddenUntilTheHostReveals() throws Exception {
        String id = strictGame();
        strict("ann", "POST", "/api/tasks/" + id + "/vote", "{\"card\":3}");
        strict("ben", "POST", "/api/tasks/" + id + "/vote", "{\"card\":5}");
        assertFalse(strict("ben", "GET", "/api/room", null).body().get("revealed").asBoolean());   // everyone voted, still hidden

        assertEquals(403, strict("ben", "POST", "/api/room/reveal", "{}").status());
        assertEquals(200, strict("ann", "POST", "/api/room/reveal", "{}").status());
        assertTrue(strict("ben", "GET", "/api/room", null).body().get("revealed").asBoolean());
    }

    // ---------- revote / accept / next task / finish ----------

    @Test
    void revote_clearsTheVotesAndStartsANewRound() throws Exception {
        startDemoGame();
        vote("ann", "e", 3);
        vote("ben", "e", 13);
        assertEquals(403, demo("ben", "POST", "/api/room/revote", "{}").status());
        assertEquals(2, demo("ann", "POST", "/api/room/revote", "{}").body().get("round").asInt());

        JsonNode state = room("ben");
        assertFalse(state.get("revealed").asBoolean());
        assertEquals(0, state.get("votedCount").asInt());
        assertEquals(2, state.get("round").asInt());
        assertEquals(200, vote("ben", "e", 5).status());                       // voting works again
    }

    @Test
    void accept_savesTheEstimate_andMovesToTheNextTask() throws Exception {
        startDemoGame();
        vote("ann", "e", 5);
        vote("ben", "e", 5);
        assertEquals(403, demo("ben", "POST", "/api/room/accept", "{\"value\":5}").status());
        assertEquals(400, demo("ann", "POST", "/api/room/accept", "{\"value\":4}").status());   // not a card

        Resp r = demo("ann", "POST", "/api/room/accept", "{\"value\":5}");
        assertEquals(200, r.status());
        assertEquals("v", r.body().get("currentTaskId").asText());             // next un-estimated task

        JsonNode tasks = demo("ann", "GET", "/api/project", null).body().get("tasks");
        assertEquals(5, task(tasks, "e").get("effort").asInt());
        JsonNode state = room("ben");
        assertEquals("v", state.get("currentTask").get("id").asText());
        assertEquals(1, state.get("round").asInt());
        assertFalse(state.get("revealed").asBoolean());
    }

    @Test
    void accept_withoutAValue_usesTheCardNearestTheAverage() throws Exception {
        startDemoGame();
        vote("ann", "e", 3);
        vote("ben", "e", 8);                                                   // average 5.5 -> nearest card is 5
        assertEquals(5, demo("ann", "POST", "/api/room/accept", "{}").body().get("effort").asInt());
    }

    @Test
    void accept_beforeReveal_returns409() throws Exception {
        startDemoGame();
        assertEquals(409, demo("ann", "POST", "/api/room/accept", "{\"value\":3}").status());
    }

    @Test
    void accept_theLastTask_finishesTheGame_thenSelectAndEndWork() throws Exception {
        String id = strictGame();
        strict("ann", "POST", "/api/tasks/" + id + "/vote", "{\"card\":8}");
        strict("ben", "POST", "/api/tasks/" + id + "/vote", "{\"card\":8}");
        strict("ann", "POST", "/api/room/reveal", "{}");
        assertEquals(200, strict("ann", "POST", "/api/room/accept", "{\"value\":8}").status());

        JsonNode done = strict("ben", "GET", "/api/room", null).body();
        assertEquals("finished", done.get("status").asText());
        assertEquals(0, done.get("tasksLeft").asInt());
        assertTrue(done.get("currentTask").isNull());

        // host puts the estimated task back up for a revote; guests can't
        assertEquals(403, strict("ben", "POST", "/api/room/select", "{\"taskId\":\"" + id + "\"}").status());
        assertEquals(200, strict("ann", "POST", "/api/room/select", "{\"taskId\":\"" + id + "\"}").status());
        JsonNode again = strict("ben", "GET", "/api/room", null).body();
        assertEquals("playing", again.get("status").asText());
        assertEquals(id, again.get("currentTask").get("id").asText());

        // ending the game sends everyone back to the waiting room
        assertEquals(403, strict("ben", "POST", "/api/room/end", "{}").status());
        assertEquals(200, strict("ann", "POST", "/api/room/end", "{}").status());
        assertEquals("lobby", strict("ben", "GET", "/api/room", null).body().get("status").asText());
    }

    @Test
    void deleteTask_beingVotedOn_sendsTheRoomBackToTheWaitingRoom() throws Exception {
        startDemoGame();
        assertEquals(200, demo("ann", "DELETE", "/api/tasks/e", null).status());
        JsonNode state = room("ben");
        assertEquals("lobby", state.get("status").asText());
        assertTrue(state.get("currentTask").isNull());
    }

    // ---------- project settings that change behaviour ----------

    @Test
    void lateJoinersOff_blocksNewPlayersWhileAGameRuns_butNotPeopleAlreadyIn() throws Exception {
        strictGame();
        assertEquals(403, strict("late", "POST", "/api/room/join", "{}").status());
        assertEquals(200, strict("ben", "POST", "/api/room/join", "{}").status());   // ben was already in
    }

    @Test
    void lateJoinersOn_lateComersCanJoinAndVoteInTheRunningRound() throws Exception {
        startDemoGame();
        assertEquals(200, join("cal").status());
        assertEquals(200, vote("cal", "e", 2).status());
        assertEquals(3, room("ann").get("participants").size());
    }

    // ---------- coffee break ----------

    @Test
    void coffee_pollOpens_oneAtATime_andShowsResultsOnlyWhenEveryoneVoted() throws Exception {
        join("ann");
        join("ben");
        assertEquals(200, demo("ann", "POST", "/api/room/coffee", "{}").status());
        assertEquals(409, demo("ben", "POST", "/api/room/coffee", "{}").status());   // one open poll at a time
        assertEquals(400, demo("ben", "POST", "/api/room/coffee/vote", "{\"yes\":\"maybe\"}").status());

        demo("ann", "POST", "/api/room/coffee/vote", "{\"yes\":true}");
        JsonNode open = room("ben").get("coffee");
        assertFalse(open.get("closed").asBoolean());
        assertEquals(1, open.get("voted").asInt());
        assertEquals(2, open.get("total").asInt());
        assertNull(open.get("yesPct"));                                        // no tallies while the poll is open

        demo("ben", "POST", "/api/room/coffee/vote", "{\"yes\":false}");
        JsonNode closed = room("ann").get("coffee");
        assertTrue(closed.get("closed").asBoolean());
        assertEquals(50, closed.get("yesPct").asInt());
        assertEquals(50, closed.get("noPct").asInt());
        assertEquals(2, closed.get("votes").asInt());
        assertEquals("tie", closed.get("majority").asText());
        assertEquals(409, demo("ann", "POST", "/api/room/coffee/vote", "{\"yes\":false}").status());   // poll is closed
    }

    @Test
    void coffee_hostCanClearThePoll_guestsCannot() throws Exception {
        join("ann");
        join("ben");
        demo("ben", "POST", "/api/room/coffee", "{}");
        assertEquals(403, demo("ben", "POST", "/api/room/coffee/close", "{}").status());
        assertEquals(200, demo("ann", "POST", "/api/room/coffee/close", "{}").status());
        assertTrue(room("ben").get("coffee").isNull());
    }

    @Test
    void coffeeOff_pollsAreRefused_andOutsidersCantStartOne() throws Exception {
        strictGame();
        assertEquals(403, strict("ann", "POST", "/api/room/coffee", "{}").status());
        join("ann");
        assertEquals(403, demo("zed", "POST", "/api/room/coffee", "{}").status());   // zed hasn't joined
    }

    // ======================================================================
    // Tags ("Categorize" user story), server-side filters, offline users
    // ======================================================================

    private List<String> ids(JsonNode tasks) {
        List<String> out = new ArrayList<>();
        tasks.forEach(t -> out.add(t.get("id").asText()));
        return out;
    }

    @Test
    void tags_areNormalisedOnCreate_andReplacedOnPatch() throws Exception {
        JsonNode t = call("POST", "/api/tasks", "x", "{\"task\":\"Laundry\",\"tags\":[\" Chore \",\"HOME\",\"chore\",\"\"]}").body();
        assertEquals(List.of("chore", "home"), names(t.get("tags")));
        JsonNode fromString = call("POST", "/api/tasks", "x", "{\"task\":\"Read\",\"tags\":\"hw, School\"}").body();
        assertEquals(List.of("hw", "school"), names(fromString.get("tags")));
        JsonNode patched = call("PATCH", "/api/tasks/" + t.get("id").asText(), "x", "{\"tags\":[\"work\"]}").body();
        assertEquals(List.of("work"), names(patched.get("tags")));
        assertEquals(0, call("POST", "/api/tasks", "x", "{\"task\":\"Plain\"}").body().get("tags").size());
    }

    @Test
    void oldTasksWithoutTags_getAnEmptyList() throws Exception {
        JsonNode d = task(call("GET", "/api/project", "x", null).body().get("tasks"), "d");
        assertTrue(d.get("tags").isArray());
        assertEquals(0, d.get("tags").size());
    }

    @Test
    void projectFilters_byTag_assignee_andStatus() throws Exception {
        JsonNode all = call("GET", "/api/project", "bob", null).body();
        assertEquals(List.of("hw", "work"), names(all.get("allTags")));
        assertEquals(7, all.get("taskCount").asInt());
        assertEquals(List.of("a", "b"), ids(call("GET", "/api/project?tag=WORK", "bob", null).body().get("tasks")));
        assertEquals(List.of("b"), ids(call("GET", "/api/project?tag=work&status=todo", "bob", null).body().get("tasks")));
        assertEquals(List.of("a", "b"), ids(call("GET", "/api/project?filter=mine", "bob", null).body().get("tasks")));
        assertEquals(List.of("a", "c"), ids(call("GET", "/api/project?status=done", "bob", null).body().get("tasks")));
        assertEquals(List.of("d", "v", "r"), ids(call("GET", "/api/project?filter=unassigned", "bob", null).body().get("tasks")));
        assertEquals(7, call("GET", "/api/project?tag=hw", "bob", null).body().get("taskCount").asInt());   // total stays unfiltered
        assertEquals(400, call("GET", "/api/project?filter=bogus", "bob", null).status());
    }

    @Test
    void offline_listsPeopleSeenBefore_butNotOnlineNow() throws Exception {
        JsonNode p = call("GET", "/api/project", "dave", null).body();
        assertEquals(List.of("stale"), names(p.get("offline")));
        assertFalse(names(p.get("offline")).contains("fresh"));
    }

    // ======================================================================
    // API-11: game passwords, access tokens / invite codes, tab identity
    // ======================================================================

    private Resp withToken(String project, String user, String client, String token, String method, String path, String jsonBody) throws Exception {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create("http://localhost:" + port + path))
                .header("Content-Type", "application/json")
                .header("x-project", project);
        if (user != null) b.header("x-user", user);
        if (client != null) b.header("x-client", client);
        if (token != null) b.header("x-token", token);
        b.method(method, jsonBody == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(jsonBody));
        HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
        return new Resp(r.statusCode(), JSON.readTree(r.body()));
    }

    private Resp login(String body) throws Exception {
        return as("Demo", null, null, "POST", "/api/login", body);
    }

    @Test
    void passwordGame_needsATokenForEveryRequest() throws Exception {
        Resp made = as("Demo", null, null, "POST", "/api/projects", "{\"name\":\"Secret\",\"password\":\"hunter2\"}");
        assertEquals(201, made.status());
        assertTrue(made.body().get("hasPassword").asBoolean());
        String token = made.body().get("token").asText();
        assertEquals(32, token.length());

        Resp without = as("Secret", "kim", "K", "GET", "/api/project", null);
        assertEquals(401, without.status());
        assertEquals("AUTH", without.body().get("code").asText());
        Resp with = withToken("Secret", "kim", "K", token, "GET", "/api/project", null);
        assertEquals(200, with.status());
        assertEquals(token, with.body().get("inviteCode").asText());
        assertEquals(401, withToken("Secret", "kim", "K", "nope", "GET", "/api/room", null).status());
    }

    @Test
    void passwordGame_loginWithPasswordOrInviteCode() throws Exception {
        String token = as("Demo", null, null, "POST", "/api/projects", "{\"name\":\"Secret\",\"password\":\"hunter2\"}").body().get("token").asText();
        Resp missing = login("{\"project\":\"Secret\",\"user\":\"kim\",\"client\":\"K\"}");
        assertEquals(401, missing.status());
        assertEquals("PASSWORD", missing.body().get("code").asText());
        assertEquals(401, login("{\"project\":\"Secret\",\"user\":\"kim\",\"client\":\"K\",\"password\":\"wrong\"}").status());
        Resp ok = login("{\"project\":\"secret\",\"user\":\"kim\",\"client\":\"K\",\"password\":\"hunter2\"}");
        assertEquals(200, ok.status());
        assertEquals(token, ok.body().get("token").asText());
        Resp invite = login("{\"project\":\"Secret\",\"user\":\"lu\",\"client\":\"L\",\"code\":\"" + token + "\"}");
        assertEquals(200, invite.status());
    }

    @Test
    void openGame_loginReturnsNoToken_andNeedsNone() throws Exception {
        Resp r = login("{\"project\":\"Demo\",\"user\":\"ola\",\"client\":\"O\"}");
        assertEquals(200, r.status());
        assertTrue(r.body().get("token").isNull());
        assertFalse(r.body().get("hasPassword").asBoolean());
        assertTrue(call("GET", "/api/project", "ola", null).body().get("inviteCode").isNull());
    }

    @Test
    void passwordChange_isHostOnly_andOldTokensStopWorking() throws Exception {
        String old = as("Demo", null, null, "POST", "/api/projects", "{\"name\":\"Secret\",\"password\":\"hunter2\"}").body().get("token").asText();
        assertEquals(200, withToken("Secret", "mo", "MO", old, "POST", "/api/room/join", "{}").status());   // host
        assertEquals(200, withToken("Secret", "ned", "NED", old, "POST", "/api/room/join", "{}").status());
        assertEquals(403, withToken("Secret", "ned", "NED", old, "PUT", "/api/project/password", "{\"password\":\"x\"}").status());
        assertEquals(403, withToken("Secret", "mo", "FAKE", old, "PUT", "/api/project/password", "{\"password\":\"x\"}").status());

        Resp changed = withToken("Secret", "mo", "MO", old, "PUT", "/api/project/password", "{\"password\":\"new-pass\"}");
        assertEquals(200, changed.status());
        String fresh = changed.body().get("token").asText();
        assertNotEquals(old, fresh);
        assertEquals(401, withToken("Secret", "mo", "MO", old, "GET", "/api/room", null).status());
        assertEquals(200, withToken("Secret", "mo", "MO", fresh, "GET", "/api/room", null).status());

        Resp removed = withToken("Secret", "mo", "MO", fresh, "PUT", "/api/project/password", "{\"password\":\"\"}");
        assertTrue(removed.body().get("token").isNull());
        assertEquals(200, as("Secret", "mo", "MO", "GET", "/api/project", null).status());
    }

    @Test
    void roomActions_needTheTabId_andTheRightTab() throws Exception {
        assertEquals(400, as("Demo", "pia", null, "POST", "/api/room/join", "{}").status());
        join("ann");                                                           // ann-tab is host
        assertEquals(409, as("Demo", "ann", "evil-tab", "POST", "/api/room/start", "{}").status());
        assertEquals(400, as("Demo", "ann", null, "POST", "/api/room/start", "{}").status());
        assertEquals(200, demo("ann", "POST", "/api/room/start", "{}").status());
    }

    // ======================================================================
    // RT-2: Server-Sent Events
    // ======================================================================

    /** Reads frames from GET /api/events until one with a data: line arrives (or a 3s deadline passes). */
    private JsonNode firstEvent(String query) throws Exception {
        HttpRequest req = HttpRequest.newBuilder(URI.create("http://localhost:" + port + "/api/events?" + query)).GET().build();
        HttpResponse<java.io.InputStream> r = http.send(req, HttpResponse.BodyHandlers.ofInputStream());
        try (var in = new java.io.BufferedReader(new java.io.InputStreamReader(r.body()))) {
            if (r.statusCode() != 200) return JSON.createObjectNode().put("status", r.statusCode());
            assertTrue(r.headers().firstValue("content-type").orElse("").startsWith("text/event-stream"));
            long deadline = System.currentTimeMillis() + 3000;
            String line;
            while (System.currentTimeMillis() < deadline && (line = in.readLine()) != null) {
                if (line.startsWith("data:")) return JSON.readTree(line.substring(5).trim());
            }
        }
        fail("no event arrived");
        return null;
    }

    @Test
    void events_streamTheRoomStateRightAway() throws Exception {
        join("ann");
        JsonNode state = firstEvent("project=Demo&user=ann&client=ann-tab");
        assertEquals("lobby", state.get("status").asText());
        assertEquals("ann", state.get("host").asText());
        assertTrue(state.get("me").get("isHost").asBoolean());
    }

    @Test
    void events_refuseANameHeldByAnotherTab_andProtectedGamesWithoutAToken() throws Exception {
        join("ann");
        assertEquals(409, firstEvent("project=Demo&user=ann&client=other-tab").get("status").asInt());
        as("Demo", null, null, "POST", "/api/projects", "{\"name\":\"Locked\",\"password\":\"pw\"}");
        assertEquals(401, firstEvent("project=Locked&user=x&client=X").get("status").asInt());
    }

    @Test
    void queue_afterAFinishedGame_reopensTheWaitingRoom_forAnyone() throws Exception {
        String id = strictGame();
        strict("ann", "POST", "/api/tasks/" + id + "/vote", "{\"card\":8}");
        strict("ben", "POST", "/api/tasks/" + id + "/vote", "{\"card\":8}");
        strict("ann", "POST", "/api/room/reveal", "{}");
        strict("ann", "POST", "/api/room/accept", "{\"value\":8}");
        assertEquals("finished", strict("ben", "GET", "/api/room", null).body().get("status").asText());

        assertEquals(200, strict("ben", "POST", "/api/room/queue", "{\"taskId\":\"" + id + "\"}").status());   // ben isn't host
        JsonNode state = strict("ann", "GET", "/api/room", null).body();
        assertEquals("lobby", state.get("status").asText());
        assertEquals(id, state.get("queuedTaskId").asText());
        assertEquals(id, strict("ann", "POST", "/api/room/start", "{}").body().get("currentTaskId").asText());
    }
}
