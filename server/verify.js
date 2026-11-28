import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { gitRun, runCommand } from "./studio.js";
import { checkCommandFor } from "./check.js";

function check(name, command, kind = "test") {
  return { id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, command, kind };
}

export async function detectVerification(workspace) {
  const checks = [];
  let pkg = null;
  try {
    pkg = JSON.parse(await fs.readFile(path.join(workspace, "package.json"), "utf8"));
  } catch {
    pkg = null;
  }
  if (pkg?.scripts?.test) checks.push(check("Unit tests", "npm test", "test"));
  if (pkg?.scripts?.lint) checks.push(check("Lint", "npm run lint", "lint"));
  if (pkg?.scripts?.build) checks.push(check("Build", "npm run build", "build"));
  if (pkg?.scripts?.typecheck) checks.push(check("Typecheck", "npm run typecheck", "typecheck"));
  else if (pkg?.devDependencies?.typescript || pkg?.dependencies?.typescript) {
    checks.push(check("Typecheck", "npx tsc --noEmit", "typecheck"));
  }
  try {
    await fs.access(path.join(workspace, "pyproject.toml"));
    checks.push(check("Pytest", "python -m pytest -q", "test"));
  } catch {
    /* no python project file */
  }
  try {
    const names = await fs.readdir(workspace);
    const hasPyTests = names.some((name) => /^test_.*\.py$/i.test(name));
    let testsHasPy = false;
    if (names.includes("tests")) {
      try {
        const nested = await fs.readdir(path.join(workspace, "tests"));
        testsHasPy = nested.some((name) => /\.py$/i.test(name));
      } catch {
        testsHasPy = false;
      }
    }
    if ((hasPyTests || testsHasPy) && !checks.some((item) => item.command.includes("pytest"))) {
      checks.push(check("Pytest", "python -m pytest -q", "test"));
    }
  } catch {
    /* folder unreadable */
  }
  return { checks: checks.slice(0, 8), source: "detected" };
}

// --- strict verification (v2): suite fingerprinting and test-evidence detection ---

const SKIP_DIRS = new Set(["node_modules", ".git", ".flint", "dist", "build", "coverage", "data", ".venv", "venv", "__pycache__"]);
const JS_TEST = /\.(test|spec)\.(js|mjs|cjs|jsx|ts|tsx|vue)$/i;
const PY_TEST = /^(test_[^/\\]+\.py|[^/\\]+_test\.py)$/i;

async function collectTestFiles(root, rel = "", depth = 0, out = []) {
  if (depth > 3) return out;
  let entries = [];
  try {
    entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const sub = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) await collectTestFiles(root, sub, depth + 1, out);
    } else if (entry.isFile() && (JS_TEST.test(entry.name) || PY_TEST.test(entry.name))) {
      out.push(sub);
    }
  }
  return out;
}

function stableStringify(value) {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function pytestSection(text) {
  const lines = String(text || "").split(/\r?\n/);
  const out = [];
  let inside = false;
  for (const line of lines) {
    if (/^\s*\[tool\.pytest/i.test(line)) inside = true;
    else if (/^\s*\[/.test(line) && inside) break;
    if (inside) out.push(line);
  }
  return out.join("\n").trim();
}

export async function suiteFingerprint(root) {
  const files = (await collectTestFiles(root)).sort();
  const parts = [];
  for (const file of files.slice(0, 200)) {
    const full = path.join(root, file);
    try {
      const data = await fs.readFile(full);
      const stat = await fs.stat(full);
      parts.push({ path: file, size: stat.size, sha256: crypto.createHash("sha256").update(data).digest("hex") });
    } catch {
      parts.push({ path: file, size: -1, sha256: "" });
    }
  }
  parts.sort((a, b) => a.path.localeCompare(b.path));
  const runner = [];
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    if (pkg.scripts && typeof pkg.scripts === "object") runner.push(stableStringify(pkg.scripts));
  } catch {
    /* no package.json */
  }
  try {
    const section = pytestSection(await fs.readFile(path.join(root, "pyproject.toml"), "utf8"));
    if (section) runner.push(section);
  } catch {
    /* no pyproject */
  }
  const blob = stableStringify({ files: parts, runner });
  return `sha256:${crypto.createHash("sha256").update(blob, "utf8").digest("hex")}`;
}

const TEST_EVIDENCE = [
  /\b\d+\s+passed\b/i,
  /\b\d+\s+passing\b/i,
  /ran\s+\d+\s+tests?/i,
  /\b\d+\s+tests?\b/i,
  /\btests?\s*[:=]?\s*\d+\b/i,
  /\b\d+\s+(ok|not ok)\b/i,
  /\b\d+\.\.\d+\b/,
  /#\s*(pass|fail)\b/i,
  /\bfail(ures)?\s*[:=]?\s*\d+\b/i,
];

export function hasTestEvidence(output) {
  const text = String(output || "").trim();
  if (!text || /no output/i.test(text)) return false;
  return TEST_EVIDENCE.some((re) => re.test(text));
}
const SPAWN_FAIL = /ENOENT|not recognized|is not recognized|command not found|no such file/i;

export async function runVerification(workspace, { checks = [], settings = null, allowed = false, task = null, worktree = null } = {}) {
  const started = Date.now();
  const root = worktree?.root || workspace;
  const configured = checkCommandFor(settings, workspace);
  const list = [...checks];
  if (configured && !list.some((item) => item.command === configured)) {
    list.unshift(check("Folder check", configured, "custom"));
  }
  const binding = {
    taskId: String(task?.id || ""),
    specHash: String(task?.approval?.contentHash || ""),
    candidate: {
      worktreeId: String(worktree?.id || "primary"),
      gitHead: "",
    },
  };
  try {
    const head = await gitRun(root, ["rev-parse", "HEAD"], 8000);
    if (head.code === 0) binding.candidate.gitHead = String(head.output || "").trim().split(/\r?\n/)[0];
  } catch {
    /* not a git repo */
  }
  const before = await suiteFingerprint(root);
  const report = {
    schema: 2,
    producer: "flint-harness",
    at: new Date().toISOString(),
    workspace: String(workspace || ""),
    candidate: String(root || ""),
    durationMs: 0,
    checks: [],
    passed: [],
    failed: [],
    skipped: [],
    unavailable: [],
    commands: [],
    suite: { before, after: "", tampered: false },
    binding,
    verdict: "",
  };
  if (!list.length) {
    report.unavailable.push({ name: "Verification", reason: "No checks configured for this folder." });
    report.verdict = "blocked";
    report.durationMs = Date.now() - started;
    return report;
  }
  if (!allowed && settings?.commands?.mode !== "allow") {
    for (const item of list) {
      report.skipped.push({
        name: item.name,
        command: item.command,
        kind: item.kind || "test",
        reason: "Commands need approval. Set Commands to Allow always, or run checks from the dock.",
      });
    }
    report.verdict = "blocked";
    report.durationMs = Date.now() - started;
    return report;
  }
  for (const item of list.slice(0, 8)) {
    const kind = item.kind || "test";
    const began = Date.now();
    let result;
    try {
      result = await runCommand(root, item.command, 600000);
    } catch (err) {
      result = { code: 1, output: err.message };
    }
    let status;
    let note = "";
    if (result.code === null) {
      status = "timeout";
      note = "The check timed out.";
    } else if (result.code === 0) {
      if (kind === "test" && !hasTestEvidence(result.output)) {
        status = "suspicious";
        note = "Exits 0 but shows no tests running. The runner looks like a no-op — completion is blocked.";
      } else {
        status = "passed";
      }
    } else if (SPAWN_FAIL.test(String(result.output || ""))) {
      status = "unavailable";
      note = "The command could not be started.";
    } else {
      status = "failed";
    }
    const entry = {
      id: item.id || item.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      name: item.name,
      command: item.command,
      kind,
      status,
      note,
      code: result.code === null ? 1 : result.code,
      ms: Date.now() - began,
      output: String(result.output || "").slice(-6000),
    };
    report.checks.push(entry);
    report.commands.push({ name: entry.name, command: entry.command, kind, code: entry.code, ms: entry.ms, output: entry.output });
    if (status === "passed") report.passed.push(entry);
    else if (status === "unavailable") report.unavailable.push(entry);
    else report.failed.push(entry);
  }
  report.suite.after = await suiteFingerprint(root);
  report.suite.tampered = report.suite.before !== report.suite.after;
  if (report.suite.tampered) report.verdict = "tampered";
  else if (report.checks.some((item) => ["failed", "timeout", "suspicious"].includes(item.status))) report.verdict = "failed";
  else if (!report.passed.length && !report.failed.length) report.verdict = "blocked";
  else report.verdict = "passed";
  report.durationMs = Date.now() - started;
  return report;
}
