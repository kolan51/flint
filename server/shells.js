import { spawn } from "node:child_process";
import fs from "node:fs";

const sessions = new Map();
let ptyModule;

function bashPath() {
  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    "/bin/bash",
  ];
  return candidates.find((item) => item && fs.existsSync(item)) || "";
}

export function listShells() {
  const shells = [];
  if (process.platform === "win32") {
    shells.push({ id: "powershell", label: "PowerShell" }, { id: "cmd", label: "Command Prompt" });
    if (bashPath()) shells.push({ id: "bash", label: "Git Bash" });
  } else {
    shells.push({ id: "bash", label: "bash" });
  }
  return shells;
}

function spec(kind) {
  if (process.platform !== "win32") return { file: process.env.SHELL || "/bin/bash", args: ["-l"] };
  if (kind === "cmd") return { file: process.env.ComSpec || "cmd.exe", args: [] };
  if (kind === "bash") {
    const file = bashPath();
    if (!file) throw new Error("Git Bash is not installed.");
    return { file, args: ["--login", "-i"] };
  }
  return { file: "powershell.exe", args: ["-NoLogo"] };
}

// A real console needs node-pty. Without it, PowerShell's `-Command -` reads the
// pipe as a script and often executes only the first character ("d" from "dir"),
// then prints a full error record. These loops read one UTF-8 line and run it
// in the same process, so `cd` sticks and a bad command is one sentence.
function powershellPipe() {
  const script = [
    "$ErrorActionPreference = 'Continue'",
    "[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false",
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false",
    "$OutputEncoding = [Console]::OutputEncoding",
    "function global:prompt { '' }",
    "while ($true) {",
    "$cwd = (Get-Location).Path",
    "Write-Output ('PS ' + $cwd + '>')",
    "$line = [Console]::In.ReadLine()",
    "if ($null -eq $line) { break }",
    "if ($line.Trim() -eq '') { continue }",
    "if ($line.Trim() -match '^(exit|quit)$') { break }",
    "try {",
    "Invoke-Expression $line *>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { if ($_.FullyQualifiedErrorId -like 'CommandNotFoundException*') { 'No such command: ' + $_.TargetObject } else { $_.Exception.Message } } else { $_.ToString() } } | Out-String -Width 200 | Write-Host -NoNewline",
    "} catch { $err = $_.Exception.Message; if ($err -like 'The term * is not recognized*') { Write-Output ('No such command: ' + $line.Trim()) } else { Write-Output $err } }",
    "}",
  ].join("; ");
  return { file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-Command", script] };
}

function bashPipe(file) {
  const script = [
    "while true; do",
    "printf 'bash %s>\\n' \"$PWD\"",
    "IFS= read -r line || break",
    "[ -z \"$line\" ] && continue",
    "case \"$line\" in exit|quit) break ;; esac",
    "eval \"$line\"",
    "done",
  ].join("\n");
  return { file, args: ["--noprofile", "--norc", "-c", script] };
}

function pipeSpec(kind) {
  if (process.platform !== "win32") return bashPipe(process.env.SHELL || "/bin/bash");
  if (kind === "cmd") return { file: process.env.ComSpec || "cmd.exe", args: ["/D", "/Q", "/K", "chcp 65001>nul"] };
  if (kind === "bash") {
    const file = bashPath();
    if (!file) throw new Error("Git Bash is not installed.");
    return bashPipe(file);
  }
  return powershellPipe();
}

function shellEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  return env;
}

async function loadPty() {
  if (ptyModule !== undefined) return ptyModule;
  try {
    const mod = await import("node-pty");
    ptyModule = mod.default || mod;
  } catch (err) {
    console.error(`Native console did not load: ${err?.message || err}`);
    ptyModule = null;
  }
  return ptyModule;
}

export async function openSession(cwd, kind = "powershell", size = {}) {
  const chosen = spec(kind);
  const id = `sh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  const pty = size.pty === false ? null : await loadPty();
  if (pty) {
    const term = pty.spawn(chosen.file, chosen.args, {
      name: "xterm-256color",
      cols: Math.max(20, Number(size.cols) || 80),
      rows: Math.max(8, Number(size.rows) || 24),
      cwd,
      env: shellEnv(),
      useConpty: process.platform === "win32",
    });
    const session = { id, kind, pty: term, listeners: new Set(), buffer: "" };
    const push = (text) => {
      session.buffer = (session.buffer + text).slice(-30000);
      for (const listener of session.listeners) listener(text);
    };
    term.onData(push);
    term.onExit(({ exitCode }) => push(`\r\n[exited ${exitCode ?? "?"}]\r\n`));
    sessions.set(id, session);
    return { id, kind, pty: true };
  }

  const piped = pipeSpec(kind);
  const child = spawn(piped.file, piped.args, {
    cwd,
    env: shellEnv(),
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const session = { id, kind, child, listeners: new Set(), buffer: "" };
  const push = (buf) => {
    const text = buf.toString();
    session.buffer = (session.buffer + text).slice(-30000);
    for (const listener of session.listeners) listener(text);
  };
  child.stdout?.on("data", push);
  child.stderr?.on("data", push);
  child.on("error", (err) => push(`\n${err.message}\n`));
  child.on("exit", (code) => push(`\n[exited ${code ?? "?"}]\n`));
  sessions.set(id, session);
  return { id, kind, pty: false };
}

export function writeSession(id, data) {
  const session = sessions.get(id);
  if (!session) throw new Error("That shell is closed.");
  const text = String(data ?? "");
  if (session.pty) {
    session.pty.write(text);
    return;
  }
  const line = /[\r\n]$/.test(text) ? text.replace(/\r?\n/g, "\n") : `${text}\n`;
  session.child.stdin.write(session.kind === "cmd" ? line.replace(/\n/g, "\r\n") : line);
}

export function resizeSession(id, cols, rows) {
  const session = sessions.get(id);
  if (!session?.pty) return;
  const width = Math.max(20, Number(cols) || 80);
  const height = Math.max(8, Number(rows) || 24);
  session.pty.resize(width, height);
}

export function listenSession(id, listener) {
  const session = sessions.get(id);
  if (!session) throw new Error("That shell is closed.");
  session.listeners.add(listener);
  if (session.buffer) listener(session.buffer);
  return () => session.listeners.delete(listener);
}

export function closeSession(id) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  if (session.pty) session.pty.kill();
  else session.child.kill();
}
