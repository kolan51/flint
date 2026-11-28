import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

export const TASK_VERSION = 1;

export const TASK_STATUSES = [
  "draft",
  "awaiting_approval",
  "approved",
  "implementing",
  "verifying",
  "review",
  "completed",
  "failed",
  "blocked",
  "cancelled",
];

const TRANSITIONS = {
  draft: ["awaiting_approval", "cancelled"],
  awaiting_approval: ["approved", "draft", "cancelled"],
  approved: ["implementing", "verifying", "cancelled"],
  implementing: ["verifying", "blocked", "failed", "cancelled"],
  verifying: ["review", "blocked", "failed", "implementing"],
  review: ["completed", "implementing", "blocked", "cancelled"],
  completed: ["draft"],
  failed: ["draft", "approved", "cancelled"],
  blocked: ["implementing", "verifying", "cancelled", "draft"],
  cancelled: ["draft"],
};

function tasksDir(workspace) {
  return path.join(workspace, ".flint", "tasks");
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isValidTaskId(id) {
  return ID_RE.test(String(id || ""));
}

function taskPath(workspace, id) {
  if (!isValidTaskId(id)) throw new Error("Task id is invalid.");
  return path.join(tasksDir(workspace), `${id}.json`);
}

function stamp() {
  return new Date().toISOString();
}

function cleanList(value) {
  return (Array.isArray(value) ? value : [])
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .slice(0, 40);
}

function canonicalJson(value) {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function approvalHash(task) {
  const spec = {
    title: task.title,
    description: task.description,
    request: task.request,
    goals: task.goals,
    nonGoals: task.nonGoals,
    acceptance: task.acceptance,
    constraints: task.constraints,
    files: task.files,
    verification: task.verification,
  };
  return `sha256:${crypto.createHash("sha256").update(canonicalJson(spec), "utf8").digest("hex")}`;
}

export const EDITABLE_FIELDS = new Set([
  "title", "description", "request", "goals", "nonGoals", "acceptance",
  "constraints", "files", "plan", "dependencies", "agentId", "model", "verification",
]);

export const PRIVILEGED_FIELDS = new Set([
  "id", "status", "approval", "verificationReport", "revision", "version",
  "worktreeId", "repairAttempts", "createdAt", "updatedAt", "history", "run", "review", "kind",
]);

export function shapeTask(raw = {}) {
  const now = stamp();
  const status = TASK_STATUSES.includes(raw.status) ? raw.status : "draft";
  return {
    version: TASK_VERSION,
    id: String(raw.id || `task_${crypto.randomBytes(4).toString("hex")}`),
    title: String(raw.title || "Untitled task").trim().slice(0, 120) || "Untitled task",
    description: String(raw.description || "").trim().slice(0, 4000),
    request: String(raw.request || "").trim().slice(0, 4000),
    goals: cleanList(raw.goals),
    nonGoals: cleanList(raw.nonGoals),
    acceptance: cleanList(raw.acceptance),
    constraints: cleanList(raw.constraints),
    files: cleanList(raw.files),
    plan: cleanList(raw.plan),
    dependencies: cleanList(raw.dependencies),
    agentId: String(raw.agentId || ""),
    model: String(raw.model || ""),
    kind: String(raw.kind || ""),
    status,
    verification: {
      checks: (Array.isArray(raw.verification?.checks) ? raw.verification.checks : [])
        .filter((item) => item && typeof item === "object")
        .slice(0, 20)
        .map((item) => ({
          id: String(item.id || "").slice(0, 64),
          name: String(item.name || "").slice(0, 80),
          command: String(item.command || "").slice(0, 240),
          kind: String(item.kind || "test"),
        })),
      requirePass: raw.verification?.requirePass !== false,
    },
    history: Array.isArray(raw.history) ? raw.history.slice(-40) : [],
    verificationReport: raw.verificationReport || null,
    assignment: raw.assignment && typeof raw.assignment === "object" ? raw.assignment : null,
    routing: raw.routing && typeof raw.routing === "object" ? raw.routing : null,
    repairAttempts: Math.max(0, Number(raw.repairAttempts) || 0),
    worktreeId: String(raw.worktreeId || ""),
    approval: {
      required: raw.approval?.required !== false,
      approvedAt: raw.approval?.approvedAt || "",
      approvedBy: raw.approval?.approvedBy || "",
      contentHash: String(raw.approval?.contentHash || ""),
    },
    revision: Math.max(0, Number(raw.revision) || 0),
    run: raw.run && typeof raw.run === "object" ? raw.run : null,
    review: raw.review && typeof raw.review === "object" ? raw.review : null,
    createdAt: raw.createdAt || now,
    updatedAt: raw.updatedAt || now,
  };
}

async function writeTask(workspace, task) {
  const dir = tasksDir(workspace);
  await fs.mkdir(dir, { recursive: true });
  const next = { ...task, updatedAt: stamp() };
  const dest = taskPath(workspace, next.id);
  const tmp = `${dest}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  try {
    await fs.rename(tmp, dest);
  } catch {
    await fs.rm(dest, { force: true }).catch(() => {});
    await fs.rename(tmp, dest);
  }
  return next;
}

function note(task, text, extra = {}) {
  const history = [...(task.history || []), { at: stamp(), text, ...extra }].slice(-40);
  return { ...task, history };
}

function rebindApproval(current, next) {
  const hash = approvalHash(next);
  const prev = {
    required: true,
    approvedAt: "",
    approvedBy: "",
    contentHash: "",
    ...(current.approval || {}),
  };
  if (prev.approvedAt && prev.contentHash !== hash) {
    return { ...next, approval: { ...prev, approvedAt: "", approvedBy: "", contentHash: hash } };
  }
  return { ...next, approval: { ...prev, contentHash: hash } };
}
export async function listTasks(workspace) {
  const dir = tasksDir(workspace);
  let names = [];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const tasks = [];
  for (const name of names.filter((item) => item.endsWith(".json") && isValidTaskId(item.slice(0, -5))).sort()) {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(dir, name), "utf8"));
      tasks.push(shapeTask(raw));
    } catch {
      /* skip broken task files */
    }
  }
  return tasks.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

export async function getTask(workspace, id) {
  try {
    return shapeTask(JSON.parse(await fs.readFile(taskPath(workspace, id), "utf8")));
  } catch {
    return null;
  }
}

export async function createTask(workspace, input = {}) {
  const src = input && typeof input === "object" ? input : {};
  const task = shapeTask({
    ...src,
    id: `task_${crypto.randomBytes(6).toString("hex")}`,
    status: "draft",
    verificationReport: null,
    approval: { required: true, approvedAt: "", approvedBy: "", contentHash: "" },
    history: [{ at: stamp(), text: "Created" }],
  });
  return writeTask(workspace, task);
}

export async function patchTask(workspace, id, body = {}, expectedRevision) {
  const current = await getTask(workspace, id);
  if (!current) throw new Error("Task not found.");
  const src = body && typeof body === "object" ? body : {};
  for (const key of Object.keys(src)) {
    if (!EDITABLE_FIELDS.has(key)) {
      throw new Error(`Field "${key}" is owned by Flint and cannot be set through the API.`);
    }
  }
  if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== (current.revision || 0)) {
    throw new Error("This task changed since you loaded it. Reload it and try again.");
  }
  let next = shapeTask({
    ...current,
    ...src,
    id: current.id,
    createdAt: current.createdAt,
    history: current.history,
    verificationReport: current.verificationReport,
    revision: (current.revision || 0) + 1,
  });
  if (src.verification !== undefined) {
    next = { ...next, verification: { ...next.verification, requirePass: true } };
  }
  next = rebindApproval(current, next);
  if (current.approval?.approvedAt && !next.approval.approvedAt && current.status === "approved") {
    next = { ...next, status: "awaiting_approval" };
  }
  next = note(next, next.approval.approvedAt !== current.approval.approvedAt
    ? "Spec changed after approval — re-approval required"
    : "Edited", {});
  return writeTask(workspace, next);
}

export async function updateTask(workspace, id, patch = {}) {
  const current = await getTask(workspace, id);
  if (!current) throw new Error("Task not found.");
  let next = shapeTask({
    ...current,
    ...patch,
    id: current.id,
    createdAt: current.createdAt,
    history: current.history,
    revision: (current.revision || 0) + 1,
  });
  next = rebindApproval(current, next);
  if (current.approval?.approvedAt && !next.approval.approvedAt && current.status === "approved") {
    next = { ...next, status: "awaiting_approval" };
  }
  next = note(next, next.approval.approvedAt !== current.approval.approvedAt
    ? "Spec changed after approval — re-approval required"
    : "Updated", {});
  return writeTask(workspace, next);
}
export function reportPassed(report) {
  return Boolean(report)
    && report.producer === "flint-harness"
    && !report.tampered
    && report.verdict === "passed";
}

export async function setTaskStatus(workspace, id, status, extra = {}, options = {}) {
  const current = await getTask(workspace, id);
  if (!current) throw new Error("Task not found.");
  const nextStatus = String(status || "");
  if (!TASK_STATUSES.includes(nextStatus)) throw new Error(`Unknown task status: ${nextStatus}`);
  const isHarness = options.source === "harness";
  const extraSafe = { ...(extra || {}) };
  if (!isHarness) delete extraSafe.verificationReport;
  if (nextStatus === "completed" && current.verification?.requirePass !== false) {
    const report = isHarness && extra?.verificationReport ? extra.verificationReport : current.verificationReport;
    if (!report || report.verdict === undefined) {
      throw new Error("This verification report predates strict verification. Run Verify again.");
    }
    if (!reportPassed(report)) {
      throw new Error("A task cannot complete without a passing, untampered verification report.");
    }
  }
  const allowed = TRANSITIONS[current.status] || [];
  if (current.status !== nextStatus && !allowed.includes(nextStatus)) {
    throw new Error(`Cannot move a task from ${current.status} to ${nextStatus}.`);
  }
  let next = shapeTask({
    ...current,
    ...extraSafe,
    status: nextStatus,
    id: current.id,
    createdAt: current.createdAt,
    history: current.history,
    revision: (current.revision || 0) + 1,
  });
  next = rebindApproval(current, next);
  next = note(next, options.note || `Status → ${nextStatus}`, { status: nextStatus });
  return writeTask(workspace, next);
}

export async function approveTask(workspace, id) {
  const current = await getTask(workspace, id);
  if (!current) throw new Error("Task not found.");
  if (current.status !== "draft" && current.status !== "awaiting_approval") {
    throw new Error("Only a draft or awaiting task can be approved.");
  }
  let next = shapeTask({
    ...current,
    status: "approved",
    revision: (current.revision || 0) + 1,
    approval: {
      required: true,
      approvedAt: stamp(),
      approvedBy: "user",
      contentHash: approvalHash(current),
    },
  });
  next = note(next, "Approved");
  return writeTask(workspace, next);
}

export function canRunTask(task) {
  if (!task) throw new Error("Task not found.");
  const runnable = ["approved", "implementing", "verifying", "review", "blocked", "failed"];
  if (!runnable.includes(task.status)) throw new Error(`A task in "${task.status}" cannot be run.`);
  if (!task.approval?.approvedAt) throw new Error("The task is not approved. Approve it before running.");
  if (task.approval.contentHash && task.approval.contentHash !== approvalHash(task)) {
    throw new Error("The task changed after it was approved. Approve it again.");
  }
  return true;
}

export async function recoverInterrupted(workspace) {
  const tasks = await listTasks(workspace);
  let count = 0;
  for (const task of tasks) {
    if (task.status === "implementing" || task.status === "verifying") {
      await setTaskStatus(workspace, task.id, "blocked", {}, { source: "harness", note: "Interrupted by a Flint restart" });
      count += 1;
    }
  }
  return count;
}

function titleFrom(request) {
  const line = String(request || "").trim().split(/\r?\n/)[0].replace(/\s+/g, " ");
  if (!line) return "Untitled task";
  return line.slice(0, 72);
}

export async function proposeTask(workspace, { request, map = "", verification = null, agentId = "", model = "" } = {}) {
  const text = String(request || "").trim();
  if (!text) throw new Error("Write what the task should do.");
  const files = [...new Set(String(map || "").split(/\r?\n/).filter((line) => line && !/^\s/.test(line)))].slice(0, 12);
  const checks = verification?.checks || [];
  const task = shapeTask({
    title: titleFrom(text),
    description: text,
    request: text,
    goals: [text.slice(0, 160)],
    nonGoals: ["Unrelated refactors", "Dependency upgrades unless required"],
    acceptance: [
      "The requested behavior works in the open folder",
      "Existing verification checks that still apply still pass",
      checks.length ? `Verification includes: ${checks.map((item) => item.name).join(", ")}` : "Verification steps are reviewed before run",
    ],
    constraints: ["Stay inside the open folder", "Keep diffs reviewable"],
    files,
    plan: [
      "Inspect the ranked files and existing patterns",
      "Implement the smallest change that meets acceptance",
      "Run the configured verification checks",
      "Leave the result in review until it is kept",
    ],
    dependencies: [],
    agentId,
    model,
    status: "awaiting_approval",
    verification: {
      checks,
      requirePass: true,
    },
    history: [{ at: stamp(), text: "Proposed from chat request" }],
  });
  return writeTask(workspace, task);
}
