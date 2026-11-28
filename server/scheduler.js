import { getTask, setTaskStatus, updateTask } from "./tasks.js";
import { runVerification, detectVerification } from "./verify.js";
import { isLocalProvider, providerOf, routeCrew } from "./modelRouter.js";
import { agentRole } from "./tools.js";

const MAX_REPAIR = 2;

const runningTasks = new Set();

export function isTaskRunning(taskId) {
  return runningTasks.has(String(taskId || ""));
}

function stamp() {
  return new Date().toISOString();
}

function pushHistory(task, text, extra = {}) {
  const history = [...(task.history || []), { at: stamp(), text, kind: "activity", ...extra }].slice(-40);
  return { ...task, history };
}

function planFromReply(text, fallback) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*\d.)]+\s*/, "").trim())
    .filter((line) => line && line.length < 200 && !/^```/.test(line));
  const picked = lines.slice(0, 8);
  return picked.length ? picked : fallback;
}

function architectPrompt(task) {
  return [
    "You are the Architect for this Flint Task. Plan only. Do not edit files.",
    `Title: ${task.title}`,
    `Request: ${task.request || task.description}`,
    task.acceptance?.length ? `Acceptance:\n${task.acceptance.map((item) => `- ${item}`).join("\n")}` : "",
    task.files?.length ? `Likely files:\n${task.files.map((item) => `- ${item}`).join("\n")}` : "",
    "Reply with a short numbered implementation plan (3 to 6 steps). Name files when you can.",
  ].filter(Boolean).join("\n\n");
}

function implementPrompt(task, report = null, issues = []) {
  const failure = report?.failed?.length
    ? `Previous verification failed:\n${report.failed.map((item) => `$ ${item.command}\nexit ${item.code}\n${item.output || ""}`).join("\n\n").slice(0, 6000)}`
    : "";
  const reviewIssues = (issues || []).length
    ? `Reviewer issues to address:\n${issues.map((item) => `- ${item}`).join("\n")}`
    : "";
  return [
    "You are the Implementer for this Flint Task. Make the smallest change that meets acceptance.",
    `Title: ${task.title}`,
    `Request: ${task.request || task.description}`,
    task.acceptance?.length ? `Acceptance:\n${task.acceptance.map((item) => `- ${item}`).join("\n")}` : "",
    task.plan?.length ? `Plan:\n${task.plan.map((item, index) => `${index + 1}. ${item}`).join("\n")}` : "",
    task.files?.length ? `Start with:\n${task.files.map((item) => `- ${item}`).join("\n")}` : "",
    "Do not weaken or delete acceptance tests to make the job look done.",
    failure,
    reviewIssues,
  ].filter(Boolean).join("\n\n");
}

function reviewerPrompt(task, report) {
  return [
    "You are the Reviewer. Do not edit files. Decide whether the change is ready to keep.",
    `Title: ${task.title}`,
    `Acceptance:\n${(task.acceptance || []).map((item) => `- ${item}`).join("\n") || "- (none)"}`,
    report
      ? `Verification: ${report.passed?.length || 0} passed, ${report.failed?.length || 0} failed, ${report.skipped?.length || 0} skipped`
      : "Verification: not run",
    'Finish with exactly one JSON line, no prose after it: {"verdict":"approve" or "needs_work","summary":"one sentence","issues":["short issue","short issue"]}.',
  ].join("\n\n");
}

export function parseReviewVerdict(text) {
  const source = String(text || "");
  const firstLine = source.trim().split(/\r?\n/)[0]?.slice(0, 200) || "";
  const valid = (value) => value && typeof value === "object" && (value.verdict === "approve" || value.verdict === "needs_work") ? value : null;
  for (let i = source.length - 1; i >= 0; i -= 1) {
    if (source[i] !== "{") continue;
    const rest = source.slice(i);
    const end = rest.lastIndexOf("}");
    if (end <= 0) continue;
    try {
      const parsed = valid(JSON.parse(rest.slice(0, end + 1)));
      if (parsed) {
        return {
          verdict: parsed.verdict,
          summary: String(parsed.summary || "").slice(0, 400),
          issues: (Array.isArray(parsed.issues) ? parsed.issues : []).map((item) => String(item).slice(0, 200)).slice(0, 12),
          source: "envelope",
        };
      }
    } catch {
      /* not a JSON object at this position */
    }
  }
  const lower = source.toLowerCase();
  const approve = /\b(approve|approved|lgtm|ready to (merge|keep))\b/.test(lower);
  const reject = /needs work|not ready|reject/.test(lower);
  return {
    verdict: approve && !reject ? "approve" : "needs_work",
    summary: firstLine,
    issues: [],
    source: approve && !reject ? "keyword" : "unparsable",
  };
}

function failureFingerprint(report) {
  return (report?.failed || []).map((item) => `${item.id || item.name}:${item.code}`).sort().join("|");
}

export function pickCrew(agents, settings) {
  const routed = routeCrew(settings, agents);
  const localOnly = settings?.routing?.mode === "local_only";
  const byRole = {};
  for (const agent of agents || []) {
    const role = agentRole(agent);
    if (localOnly && !isLocalProvider(providerOf(settings, agent))) continue;
    if (!byRole[role]) byRole[role] = agent;
  }
  const resolve = (job) => {
    const route = routed[job];
    if (route?.agentId) {
      const hit = (agents || []).find((item) => item.id === route.agentId);
      if (hit && (!localOnly || isLocalProvider(providerOf(settings, hit)))) return { ...hit, route };
    }
    if (byRole[job]) return { ...byRole[job], route: { ...route, agentId: byRole[job].id, reason: `Seat ${job}.` } };
    return null;
  };
  const anyAgent = (agents || [])[0] || null;
  const localAgent = (agents || []).find((item) => !localOnly || isLocalProvider(providerOf(settings, item))) || null;
  return {
    architect: resolve("architect") || resolve("lead"),
    implementer: resolve("implementer") || resolve("apply") || (localOnly ? localAgent : anyAgent),
    verifier: resolve("verifier"),
    reviewer: resolve("reviewer"),
    routes: routed,
  };
}
async function orchestrate(workspace, taskId, {
  settings,
  agents,
  signal,
  emit,
  runAgentTurn = null,
} = {}) {
  let task = await getTask(workspace, taskId);
  if (!task) throw new Error("Task not found.");
  if (signal?.aborted) throw new Error("Cancelled.");

  if (task.status === "awaiting_approval" || task.status === "draft") {
    throw new Error("Approve the task before running the crew.");
  }

  const crew = pickCrew(agents || [], settings || {});
  const assignment = {
    architect: crew.architect ? { id: crew.architect.id, name: crew.architect.name, reason: crew.architect.route?.reason || "" } : null,
    implementer: crew.implementer ? { id: crew.implementer.id, name: crew.implementer.name, reason: crew.implementer.route?.reason || "" } : null,
    verifier: crew.verifier ? { id: crew.verifier.id, name: crew.verifier.name, reason: crew.verifier.route?.reason || "" } : null,
    reviewer: crew.reviewer ? { id: crew.reviewer.id, name: crew.reviewer.name, reason: crew.reviewer.route?.reason || "" } : null,
  };

  const run = { runId: `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}` };

  task = await updateTask(workspace, taskId, {
    assignment,
    routing: crew.routes,
    agentId: assignment.implementer?.id || task.agentId,
    model: crew.implementer?.model || task.model,
    run: { ...run, job: "crew", phase: "assigned", at: stamp() },
  });
  task = pushHistory(task, "Crew assigned", { assignment });
  task = await updateTask(workspace, taskId, { history: task.history, assignment, routing: crew.routes });
  emit?.({ type: "activity", text: "Crew assigned", assignment, task });

  const fallbackPlan = task.plan?.length
    ? task.plan
    : [
      "Inspect ranked files and acceptance criteria",
      "Implement the smallest change that meets acceptance",
      "Run verification without rewriting the criteria",
    ];

  if (crew.architect) {
    emit?.({ type: "status", job: "architect", agentId: crew.architect.id, text: `${crew.architect.name}: Planning` });
    task = pushHistory(task, `${crew.architect.name}: Planning`, { job: "architect" });
    task = await updateTask(workspace, taskId, { history: task.history, run: { ...run, job: "architect", phase: "planning", at: stamp() } });
    let plan = fallbackPlan;
    let architectReply = "";
    if (runAgentTurn) {
      const turn = await runAgentTurn({
        agent: crew.architect,
        job: "architect",
        mode: "plan",
        prompt: architectPrompt(task),
      });
      architectReply = String(turn?.reply || "");
      plan = planFromReply(architectReply, fallbackPlan);
    }
    task = await updateTask(workspace, taskId, {
      plan,
      run: { ...run, job: "architect", phase: "planned", at: stamp() },
      history: [...(task.history || []), {
        at: stamp(),
        text: `${crew.architect.name}: Plan ready`,
        job: "architect",
        plan,
        reply: architectReply.slice(0, 4000),
      }],
    });
    emit?.({ type: "activity", job: "architect", text: "Plan ready", plan, task });
  }
  if (task.status === "approved" || task.status === "blocked" || task.status === "failed" || task.status === "review" || task.status === "implementing") {
    if (task.status !== "implementing") {
      task = await setTaskStatus(workspace, taskId, "implementing", { run: { ...run, job: "implementer", phase: "implementing", at: stamp() } }, { source: "harness" });
    }
  }

  let attempts = Number(task.repairAttempts || 0);
  let report = null;
  let lastFingerprint = "";

  const runImplementer = async (failureReport, reviewIssues) => {
    if (!crew.implementer) return;
    emit?.({ type: "status", job: "implementer", agentId: crew.implementer.id, text: `${crew.implementer.name}: Implementing` });
    task = await updateTask(workspace, taskId, {
      run: { ...run, job: "implementer", phase: "implementing", at: stamp() },
      history: [...(task.history || []), {
        at: stamp(),
        text: `${crew.implementer.name}: Implementing`,
        job: "implementer",
        kind: "activity",
      }],
    });
    if (!runAgentTurn) return;
    const turn = await runAgentTurn({
      agent: crew.implementer,
      job: "implementer",
      mode: "act",
      prompt: implementPrompt(task, failureReport, reviewIssues),
    });
    task = await updateTask(workspace, taskId, {
      run: { ...run, job: "implementer", phase: "implemented", at: stamp() },
      history: [...(task.history || []), {
        at: stamp(),
        text: `${crew.implementer.name}: Implementation turn finished`,
        job: "implementer",
        reply: String(turn?.reply || "").slice(0, 4000),
      }],
    });
    emit?.({ type: "activity", job: "implementer", text: "Implementation turn finished", task });
  };

  await runImplementer(null);

  while (attempts <= MAX_REPAIR) {
    if (signal?.aborted) throw new Error("Cancelled.");
    if (task.status !== "verifying") {
      task = await setTaskStatus(workspace, taskId, "verifying", { run: { ...run, job: "verifier", phase: "verifying", at: stamp() } }, { source: "harness" });
    }
    if (assignment.verifier) {
      emit?.({ type: "status", job: "verifier", agentId: assignment.verifier.id, text: `${assignment.verifier.name}: Running checks` });
      task = await updateTask(workspace, taskId, {
        run: { ...run, job: "verifier", phase: "verifying", at: stamp() },
        history: [...(task.history || []), {
          at: stamp(),
          text: `${assignment.verifier.name}: Running checks`,
          job: "verifier",
          kind: "activity",
        }],
      });
    }
    const checks = task.verification?.checks?.length
      ? task.verification.checks
      : (await detectVerification(workspace)).checks;
    report = await runVerification(workspace, {
      checks,
      settings,
      allowed: settings?.commands?.mode === "allow",
      task,
    });
    emit?.({ type: "verification", report, task });

    if (!report.failed.length && (report.passed.length || report.skipped.length || report.unavailable.length)) {
      if (!report.passed.length && report.skipped.length) {
        task = await setTaskStatus(workspace, taskId, "blocked", { verificationReport: report, repairAttempts: attempts, run: { ...run, job: "verifier", phase: "blocked", at: stamp() } }, { source: "harness", note: "Verification was skipped until commands are allowed." });
        return { task, report, crew: assignment, stopped: "Verification was skipped until commands are allowed." };
      }
      if (!report.passed.length && report.unavailable.length && !report.skipped.length) {
        task = await setTaskStatus(workspace, taskId, "blocked", { verificationReport: report, repairAttempts: attempts, run: { ...run, job: "verifier", phase: "blocked", at: stamp() } }, { source: "harness", note: "No verification checks are available for this folder." });
        return { task, report, crew: assignment, stopped: "No verification checks are available for this folder." };
      }
      break;
    }

    const fingerprint = failureFingerprint(report);
    if (fingerprint && fingerprint === lastFingerprint) {
      task = await setTaskStatus(workspace, taskId, "blocked", {
        verificationReport: report,
        repairAttempts: attempts,
        run: { ...run, job: "verifier", phase: "blocked", at: stamp() },
      }, { source: "harness", note: "The same checks failed twice in a row with identical results — the repair loop stopped instead of looping." });
      return { task, report, crew: assignment, stopped: "The same failure happened twice in a row — repair loop stopped." };
    }
    lastFingerprint = fingerprint;

    attempts += 1;
    if (attempts > MAX_REPAIR) {
      task = await setTaskStatus(workspace, taskId, "blocked", { verificationReport: report, repairAttempts: attempts, run: { ...run, job: "verifier", phase: "blocked", at: stamp() } }, { source: "harness", note: `Verification failed after ${MAX_REPAIR} repair attempts.` });
      return { task, report, crew: assignment, stopped: `Verification failed after ${MAX_REPAIR} repair attempts.` };
    }
    task = await setTaskStatus(workspace, taskId, "implementing", { verificationReport: report, repairAttempts: attempts, run: { ...run, job: "implementer", phase: "repairing", at: stamp() } }, { source: "harness" });
    task = await updateTask(workspace, taskId, {
      history: [...(task.history || []), {
        at: stamp(),
        text: `Repair loop ${attempts}/${MAX_REPAIR}`,
        job: "implementer",
        kind: "activity",
      }],
    });
    emit?.({ type: "activity", job: "implementer", text: `Repair loop ${attempts}/${MAX_REPAIR}`, task });
    await runImplementer(report);
  }
  let review = null;
  if (crew.reviewer) {
    emit?.({ type: "status", job: "reviewer", agentId: crew.reviewer.id, text: `${crew.reviewer.name}: Examining diff` });
    let reviewReply = "";
    if (runAgentTurn) {
      const turn = await runAgentTurn({
        agent: crew.reviewer,
        job: "reviewer",
        mode: "plan",
        prompt: reviewerPrompt(task, report),
      });
      reviewReply = String(turn?.reply || "");
    }
    review = { ...parseReviewVerdict(reviewReply), at: stamp() };
    task = await updateTask(workspace, taskId, {
      run: { ...run, job: "reviewer", phase: "reviewed", at: stamp() },
      review,
      history: [...(task.history || []), {
        at: stamp(),
        text: `${crew.reviewer.name}: Review — ${review.verdict}`,
        job: "reviewer",
        kind: "activity",
        review,
        reply: reviewReply.slice(0, 4000),
      }],
    });

    if (review.verdict === "needs_work" && attempts < MAX_REPAIR) {
      attempts += 1;
      task = await setTaskStatus(workspace, taskId, "implementing", { repairAttempts: attempts, run: { ...run, job: "implementer", phase: "repairing", at: stamp() } }, { source: "harness", note: "The reviewer reported issues — one more bounded repair round." });
      await runImplementer(report, review.issues);
      task = await setTaskStatus(workspace, taskId, "verifying", { run: { ...run, job: "verifier", phase: "verifying", at: stamp() } }, { source: "harness" });
      const checks = task.verification?.checks?.length
        ? task.verification.checks
        : (await detectVerification(workspace)).checks;
      report = await runVerification(workspace, {
        checks,
        settings,
        allowed: settings?.commands?.mode === "allow",
        task,
      });
      emit?.({ type: "verification", report, task });
      if (report.failed.length) {
        task = await setTaskStatus(workspace, taskId, "blocked", {
          verificationReport: report,
          repairAttempts: attempts,
          run: { ...run, job: "verifier", phase: "blocked", at: stamp() },
        }, { source: "harness", note: "The post-review repair round failed verification and the repair budget is spent." });
        return { task, report, crew: assignment, review, stopped: "The post-review repair round failed verification." };
      }
    } else if (review.verdict === "needs_work") {
      task = await setTaskStatus(workspace, taskId, "blocked", {
        verificationReport: report,
        repairAttempts: attempts,
        review,
        run: { ...run, job: "reviewer", phase: "blocked", at: stamp() },
      }, { source: "harness", note: "The reviewer reported issues and the repair budget is spent." });
      return { task, report, crew: assignment, review, stopped: "The reviewer reported issues and the repair budget is spent." };
    }
  }

  task = await setTaskStatus(workspace, taskId, "review", {
    verificationReport: report,
    repairAttempts: attempts,
    review,
    run: { ...run, job: "reviewer", phase: "review", at: stamp() },
  }, { source: "harness" });
  emit?.({ type: "activity", text: "Ready for review", task });
  return { task, report, crew: assignment, review, stopped: "" };
}

export async function runTaskOrchestration(workspace, taskId, options = {}) {
  const key = String(taskId || "");
  if (runningTasks.has(key)) throw new Error("This task already has a run in progress.");
  runningTasks.add(key);
  try {
    return await orchestrate(workspace, taskId, options);
  } finally {
    runningTasks.delete(key);
  }
}
