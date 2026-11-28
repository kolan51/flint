import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const electron = createRequire(import.meta.url)("electron");
const file = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : (process.env.SHELL || "/bin/bash");
const args = process.platform === "win32" ? "[]" : "['-l']";
const probe = `
import("node-pty").then((mod) => {
  const pty = mod.default || mod;
  const term = pty.spawn(${JSON.stringify(file)}, ${args}, {
    name: "xterm-256color",
    cols: 80,
    rows: 24,
    cwd: process.cwd(),
    useConpty: process.platform === "win32",
  });
  let got = "";
  term.onData((chunk) => { got += chunk; });
  setTimeout(() => {
    try { term.kill(); } catch {}
    if (!got.trim()) {
      console.error("The native console produced no output inside Electron.");
      process.exit(1);
    }
    console.log("Native console loads inside Electron.");
    process.exit(0);
  }, 2500);
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
`;

const child = spawn(electron, ["-e", probe], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  stdio: "inherit",
});
child.on("exit", (code) => process.exit(code ?? 1));
