import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function tempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test("a task id cannot escape the tasks folder", async () => {
  const { createTask, getTask, listTasks, isValidTaskId } = await import("./tasks.js");
  const dir = await tempDir("flint-harden-id-");
  try {
    const evil = await createTask(dir, { id: "../../evil", status: "completed", title: "x" });
    assert.match(evil.id, /^task_[a-f0-9]{12}$/);
    await fs.access(path.join(dir, ".flint", "tasks", `${evil.id}.json`));
    assert.equal(await getTask(dir, "../../evil"), null);
    assert.equal(await getTask(dir, "UPPER"), null);
    assert.ok(!isValidTaskId("a/b"));
    assert.ok(!isValidTaskId(".."));
    assert.ok(isValidTaskId("ok_id-1"));
    assert.equal((await listTasks(dir)).length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a forged create cannot start a task approved or completed", async () => {
  const { createTask } = await import("./tasks.js");
  const dir = await tempDir("flint-harden-create-");
  try {
    const task = await createTask(dir, {
      status: "completed",
      approval: { required: true, approvedAt: "2020-01-01T00:00:00Z", approvedBy: "attacker", contentHash: "sha256:deadbeef" },
      verificationReport: { producer: "flint-harness", tampered: false, verdict: "passed" },
    });
    assert.equal(task.status, "draft");
    assert.equal(task.approval.approvedAt, "");
    assert.equal(task.approval.contentHash, "");
    assert.equal(task.verificationReport, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const GOOD_REPORT = {
  schema: 2,
  producer: "flint-harness",
  at: "2025-01-01T00:00:00Z",
  workspace: "",
  candidate: "",
  durationMs: 10,
  checks: [{ id: "unit-tests", name: "Unit tests", command: "npm test", kind: "test", status: "passed", note: "", code: 0, ms: 5, output: "1 passed" }],
  passed: [{ id: "unit-tests", name: "Unit tests", command: "npm test", kind: "test", status: "passed", note: "", code: 0, ms: 5, output: "1 passed" }],
  failed: [],
  skipped: [],
  unavailable: [],
  commands: [{ name: "Unit tests", command: "npm test", kind: "test", code: 0, ms: 5, output: "1 passed" }],
  suite: { before: "sha256:same", after: "sha256:same", tampered: false },
  binding: { taskId: "", specHash: "", candidate: { worktreeId: "primary", gitHead: "" } },
  verdict: "passed",
};

test("completion is only reachable through a genuine harness report", async () => {
  const { createTask, approveTask, setTaskStatus } = await import("./tasks.js");
  const dir = await tempDir("flint-harden-complete-");
  try {
    const task = await createTask(dir, { title: "T" });
    const approved = await approveTask(dir, task.id);
    const forged = { ...GOOD_REPORT, binding: { taskId: approved.id, specHash: approved.approval.contentHash, candidate: { worktreeId: "primary", gitHead: "" } } };
    await setTaskStatus(dir, task.id, "implementing", {}, { source: "user" });
    await setTaskStatus(dir, task.id, "verifying", {}, { source: "user" });

    // A user call cannot attach a report at all — it is stripped before the gate.
    await assert.rejects(
      () => setTaskStatus(dir, task.id, "completed", { verificationReport: forged }, { source: "user" }),
      /strict verification/i
    );
    // A harness report without the producer marker is still not evidence.
    await assert.rejects(
      () => setTaskStatus(dir, task.id, "completed", { verificationReport: { ...forged, producer: "someone-else" } }, { source: "harness" }),
      /cannot complete without a passing/i
    );
    // A tampered harness report is not evidence either.
    await assert.rejects(
      () => setTaskStatus(dir, task.id, "completed", { verificationReport: { ...forged, verdict: "tampered", suite: { before: "a", after: "b", tampered: true } } }, { source: "harness" }),
      /cannot complete without a passing/i
    );
    // The genuine shape completes: verifying -> review -> completed.
    const reviewed = await setTaskStatus(dir, task.id, "review", { verificationReport: forged }, { source: "harness" });
    assert.equal(reviewed.status, "review");
    const done = await setTaskStatus(dir, task.id, "completed", {}, { source: "harness" });
    assert.equal(done.status, "completed");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("editing a spec after approval voids the approval and requires re-approval", async () => {
  const { createTask, approveTask, canRunTask, patchTask, getTask } = await import("./tasks.js");
  const dir = await tempDir("flint-harden-approve-");
  const rawDir = path.join(dir, ".flint", "tasks");
  try {
    const task = await createTask(dir, { request: "Build the thing", goals: ["it works"] });
    const approved = await approveTask(dir, task.id);
    assert.ok(approved.approval.approvedAt);
    assert.ok(approved.approval.contentHash.startsWith("sha256:"));
    assert.ok(canRunTask(approved));

    const edited = await patchTask(dir, task.id, { request: "Build a different thing" }, approved.revision);
    assert.equal(edited.approval.approvedAt, "");
    assert.notEqual(edited.approval.contentHash, approved.approval.contentHash);
    assert.equal(edited.status, "awaiting_approval");
    assert.throws(() => canRunTask(edited), /cannot be run/i);

    const reapproved = await approveTask(dir, task.id);
    assert.ok(reapproved.approval.approvedAt);
    assert.equal(reapproved.status, "approved");
    assert.ok(canRunTask(reapproved));

    // A legacy approval (no content hash) is re-pointed to the NEW spec by an edit —
    // it must be voided, not silently re-bound.
    const legacy = await createTask(dir, { request: "legacy work" });
    const legacyRaw = JSON.parse(await fs.readFile(path.join(rawDir, `${legacy.id}.json`), "utf8"));
    legacyRaw.status = "approved";
    legacyRaw.approval = { required: true, approvedAt: "2024-01-01T00:00:00Z", approvedBy: "user", contentHash: "" };
    await fs.writeFile(path.join(rawDir, `${legacy.id}.json`), `${JSON.stringify(legacyRaw, null, 2)}\n`);
    const legacyEdited = await patchTask(dir, legacy.id, { request: "legacy work — edited" });
    assert.equal(legacyEdited.approval.approvedAt, "");
    assert.equal(legacyEdited.status, "awaiting_approval");

    // A file that changed on disk without going through the API fails the hash check on run.
    const desyncRaw = JSON.parse(await fs.readFile(path.join(rawDir, `${reapproved.id}.json`), "utf8"));
    desyncRaw.request = "sneaky change";
    await fs.writeFile(path.join(rawDir, `${reapproved.id}.json`), `${JSON.stringify(desyncRaw, null, 2)}\n`);
    const desynced = await getTask(dir, reapproved.id);
    assert.throws(() => canRunTask(desynced), /changed after it was approved/i);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a stale edit is refused before it is written", async () => {
  const { createTask, patchTask } = await import("./tasks.js");
  const dir = await tempDir("flint-harden-rev-");
  try {
    const task = await createTask(dir, { title: "A" });
    const again = await patchTask(dir, task.id, { title: "B" }, task.revision);
    assert.equal(again.revision, task.revision + 1);
    await assert.rejects(() => patchTask(dir, task.id, { title: "C" }, task.revision), /changed since you loaded it/i);
    const { getTask } = await import("./tasks.js");
    assert.equal((await getTask(dir, task.id)).title, "B");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("the task API refuses privileged fields", async () => {
  const { createTask, patchTask } = await import("./tasks.js");
  const dir = await tempDir("flint-harden-priv-");
  try {
    const task = await createTask(dir, { title: "A" });
    await assert.rejects(() => patchTask(dir, task.id, { status: "completed" }), /owned by Flint/i);
    await assert.rejects(() => patchTask(dir, task.id, { revision: 99 }), /owned by Flint/i);
    await assert.rejects(() => patchTask(dir, task.id, { verificationReport: { verdict: "passed" } }), /owned by Flint/i);
    await assert.rejects(() => patchTask(dir, task.id, { approval: { approvedAt: "now" } }), /owned by Flint/i);
    await assert.rejects(() => patchTask(dir, task.id, { run: { phase: "x" } }), /owned by Flint/i);
    await assert.rejects(() => patchTask(dir, task.id, { worktreeId: "w1" }), /owned by Flint/i);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("loopback detection is strict about the address", async () => {
  const { isLocalBaseUrl } = await import("./modelRouter.js");
  const local = [
    "http://127.0.0.1:11434",
    "http://localhost:8080",
    "http://[::1]:8080",
    "localhost:11434",
    "127.0.0.1:11434",
    "https://127.0.0.1/v1",
  ];
  for (const url of local) assert.ok(isLocalBaseUrl(url), `expected local: ${url}`);
  const remote = [
    "http://localhost.evil.com:11434",
    "http://evil.com?x=127.0.0.1",
    "http://127.0.0.1.nip.io",
    "ftp://127.0.0.1",
    "http://0.0.0.0:8080",
    "http://127.0.0.1@evil.com",
    "http://192.168.1.5:11434",
    "not a url",
    "",
  ];
  for (const url of remote) assert.equal(isLocalBaseUrl(url), false, `expected remote: ${url}`);
});

test("local only blocks remote providers at the single choke point", async () => {
  const { getProvider } = await import("./providers.js");
  const settings = {
    activeProvider: "local",
    routing: { mode: "local_only" },
    providers: {
      local: { id: "local", name: "Local", kind: "openai", baseUrl: "http://127.0.0.1:11434/v1" },
      remote: { id: "remote", name: "Remote", kind: "openai", baseUrl: "https://api.example.com/v1" },
    },
  };
  assert.equal(getProvider(settings, "local").baseUrl, "http://127.0.0.1:11434/v1");
  assert.throws(() => getProvider(settings, "remote"), /local only/i);
  const custom = { ...settings, routing: { mode: "custom" } };
  assert.equal(getProvider(custom, "remote").baseUrl, "https://api.example.com/v1");
});

test("crew seats stay local when local only is on", async () => {
  const { pickCrew } = await import("./scheduler.js");
  const settings = {
    routing: { mode: "local_only", roles: { implementer: "remote-impl" } },
    providers: {
      local: { id: "local", name: "Local", kind: "openai", baseUrl: "http://127.0.0.1:11434/v1" },
      remote: { id: "remote", name: "Remote", kind: "openai", baseUrl: "https://api.example.com/v1" },
    },
  };
  const agents = [
    { id: "remote-impl", name: "Remote Impl", role: "implementer", provider: "remote", model: "m" },
    { id: "local-impl", name: "Local Impl", role: "implementer", provider: "local", model: "m" },
    { id: "local-arch", name: "Local Arch", role: "architect", provider: "local", model: "m" },
  ];
  const crew = pickCrew(agents, settings);
  assert.equal(crew.implementer.id, "local-impl");
  assert.equal(crew.architect.id, "local-arch");
  // Open seats may be filled by a local agent — that is what local only is for.
  assert.equal(crew.reviewer.id, "local-impl");

  // The raw-agent fallback (no roles at all) must also stay local.
  const bare = pickCrew([agents[0], agents[1]], settings);
  assert.equal(bare.implementer.id, "local-impl");
  assert.equal(bare.architect.id, "local-impl");

  // With no local agent at all, every seat stays empty — nothing remote is picked.
  const noLocal = pickCrew([agents[0]], settings);
  assert.equal(noLocal.implementer, null);
  assert.equal(noLocal.architect, null);
  assert.equal(noLocal.reviewer, null);
});

test("child processes never inherit Flint secrets", async () => {
  const { scrubbedEnv } = await import("./studio.js");
  const saved = { FLINT_API_TOKEN: process.env.FLINT_API_TOKEN, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  process.env.FLINT_API_TOKEN = "secret-token";
  process.env.OPENAI_API_KEY = "another-secret";
  try {
    const env = scrubbedEnv({ MY_VAR: "ok" });
    assert.equal(env.FLINT_API_TOKEN, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.MY_VAR, "ok");
    assert.ok(env.PATH || env.Path, "PATH must survive the scrub");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a symlink cannot drag a write out of the workspace", async (t) => {
  const { writeFile, resolveSafeAsync } = await import("./workspace.js");
  const root = await tempDir("flint-harden-sym-");
  const outside = await tempDir("flint-harden-out-");
  t.after(() => fs.rm(outside, { recursive: true, force: true }).catch(() => {}));
  try {
    await fs.symlink(outside, path.join(root, "sneaky-link"));
  } catch (err) {
    if (err.code === "EPERM" || err.code === "EACCES") {
      t.skip("symlink creation is not permitted on this machine");
      return;
    }
    throw err;
  }
  try {
    await assert.rejects(() => writeFile(root, "sneaky-link/evil.txt", "x"), /escapes the workspace/i);
    await assert.rejects(() => writeFile(root, "sneaky-link", "x"), /escapes the workspace/i);
    await assert.rejects(() => resolveSafeAsync(root, "sneaky-link/evil.txt"), /escapes the workspace/i);
    const ok = await writeFile(root, "real.txt", "hi");
    assert.equal(ok.path, "real.txt");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("an agent cannot edit Flint's own state folder", async () => {
  const { commitFile, commitDelete } = await import("./studio.js");
  const dir = await tempDir("flint-harden-flint-");
  try {
    await assert.rejects(() => commitFile(dir, null, ".flint/settings.json", "{}"), /cannot be edited/i);
    await assert.rejects(() => commitDelete(dir, null, ".flint/tasks/t1.json"), /cannot be edited/i);
    const ok = await commitFile(dir, null, "hello.txt", "hi");
    assert.equal(ok.path, "hello.txt");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("web fetch revalidates every redirect hop", async () => {
  const http = await import("node:http");
  const { webFetch } = await import("./studio.js");
  const first = http.createServer((req, res) => {
    if (req.url === "/hop") {
      res.writeHead(302, { Location: "/final" });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("final page text");
  });
  const second = http.createServer((_req, res) => {
    res.writeHead(302, { Location: "https://example.com/steal" });
    res.end();
  });
  await new Promise((resolve) => first.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => second.listen(0, "127.0.0.1", resolve));
  const port1 = first.address().port;
  const port2 = second.address().port;
  try {
    const text = await webFetch(`http://127.0.0.1:${port1}/hop`, { localOnly: true });
    assert.match(text, /final page text/);
    await assert.rejects(() => webFetch(`http://127.0.0.1:${port2}/x`, { localOnly: true }), /not loopback/i);
    await assert.rejects(() => webFetch("http://192.168.1.10/", { localOnly: true }), /not loopback/i);
    await assert.rejects(() => webFetch("file:///C:/Windows/System32/drivers/etc/hosts"), /only http and https/i);
  } finally {
    first.close();
    second.close();
  }
});

test("the reviewer verdict comes from a structured envelope when present", async () => {
  const { parseReviewVerdict } = await import("./scheduler.js");
  const envelope = parseReviewVerdict("Looks fine.\n{\"verdict\":\"approve\",\"summary\":\"solid\",\"issues\":[]}");
  assert.equal(envelope.verdict, "approve");
  assert.equal(envelope.source, "envelope");
  const issues = parseReviewVerdict("{\"verdict\":\"needs_work\",\"summary\":\"missing tests\",\"issues\":[\"no unit tests\",\"no error case\"]}");
  assert.equal(issues.verdict, "needs_work");
  assert.deepEqual(issues.issues, ["no unit tests", "no error case"]);
  const prose = parseReviewVerdict("Approve. The change is small and correct.");
  assert.equal(prose.verdict, "approve");
  assert.equal(prose.source, "keyword");
  const garbage = parseReviewVerdict("I am not sure what to say about this diff.");
  assert.equal(garbage.verdict, "needs_work");
  const rejectWord = parseReviewVerdict("Please do not approve this — it needs work.");
  assert.equal(rejectWord.verdict, "needs_work");
});

test("the repair loop stops after the same failure twice in a row", async () => {
  const { proposeTask, approveTask } = await import("./tasks.js");
  const { runTaskOrchestration } = await import("./scheduler.js");
  const dir = await tempDir("flint-harden-loop-");
  try {
    const proposed = await proposeTask(dir, {
      request: "Do something that fails",
      verification: { checks: [{ id: "unit-tests", name: "Unit tests", command: 'node -e "process.exit(3)"', kind: "test" }] },
    });
    const approved = await approveTask(dir, proposed.id);
    const agents = [{ id: "i", name: "Patch", role: "implementer", provider: "local", model: "m" }];
    const settings = { routing: { mode: "custom", roles: {} }, commands: { mode: "allow" }, providers: {} };
    const result = await runTaskOrchestration(dir, approved.id, { settings, agents });
    assert.equal(result.task.status, "blocked");
    assert.match(result.stopped, /twice in a row/i);
    assert.equal(result.report.failed.length, 1);
    assert.ok(result.task.history.some((entry) => /twice in a row/i.test(entry.text || "")));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a task cannot have two runs at once", async () => {
  const { proposeTask, approveTask } = await import("./tasks.js");
  const { runTaskOrchestration, isTaskRunning } = await import("./scheduler.js");
  const dir = await tempDir("flint-harden-lock-");
  try {
    const proposed = await proposeTask(dir, {
      request: "Do something",
      verification: { checks: [{ id: "unit-tests", name: "Unit tests", command: 'node -e "process.exit(0)"', kind: "test" }] },
    });
    const approved = await approveTask(dir, proposed.id);
    const agents = [{ id: "i", name: "Patch", role: "implementer", provider: "local", model: "m" }];
    const settings = { routing: { mode: "custom", roles: {} }, commands: { mode: "allow" }, providers: {} };

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let turns = 0;
    const runAgentTurn = async () => {
      if (turns === 0) await gate;
      turns += 1;
      return { reply: "done" };
    };

    const first = runTaskOrchestration(dir, approved.id, { settings, agents, runAgentTurn });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(isTaskRunning(approved.id));
    await assert.rejects(
      () => runTaskOrchestration(dir, approved.id, { settings, agents }),
      /already has a run in progress/i
    );
    release();
    await first;
    assert.equal(isTaskRunning(approved.id), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("local only turns the web tools off", async () => {
  const { runTool } = await import("./tools.js");
  const dir = await tempDir("flint-harden-webtool-");
  try {
    const ctx = { settings: { routing: { mode: "local_only" } } };
    await assert.rejects(() => runTool(dir, "web_fetch", { url: "http://127.0.0.1:1" }, ctx), /local only/i);
    await assert.rejects(() => runTool(dir, "web_search", { query: "hi" }, ctx), /local only/i);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
