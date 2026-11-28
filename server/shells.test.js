import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { closeSession, listenSession, openSession, writeSession } from "./shells.js";

function watch(session) {
  let buf = "";
  const stop = listenSession(session.id, (chunk) => { buf += chunk; });
  return {
    stop,
    text: () => buf,
    async until(needle, ms = 8000) {
      const start = Date.now();
      while (!buf.includes(needle)) {
        if (Date.now() - start > ms) throw new Error(`missing ${JSON.stringify(needle)}\n${buf}`);
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    },
  };
}

test("powershell runs the whole line and a bad command stays one sentence", async () => {
  const session = await openSession(os.tmpdir(), "powershell", { pty: false });
  const shell = watch(session);
  try {
    await shell.until("PS ");
    writeSession(session.id, "Write-Output 'desk-ok'");
    await shell.until("desk-ok");
    writeSession(session.id, "Set-Location ..; Write-Output ('MOVED ' + (Get-Location).Path)");
    await shell.until("MOVED ");
    const moved = shell.text().match(/MOVED (.+)/);
    assert.ok(moved);
    assert.notEqual(moved[1].trim().toLowerCase(), os.tmpdir().toLowerCase());
    writeSession(session.id, "nope");
    await shell.until("No such command: nope");
    const text = shell.text();
    assert.match(text, /desk-ok/);
    assert.match(text, /No such command: nope/);
    assert.equal(text.includes("CommandNotFoundException"), false);
    assert.equal(text.includes("ObjectNotFound: (d:String)"), false);
    assert.equal(text.includes("CategoryInfo"), false);
  } finally {
    shell.stop();
    closeSession(session.id);
  }
});

test("cmd runs a whole line", async () => {
  const session = await openSession(os.tmpdir(), "cmd", { pty: false });
  const shell = watch(session);
  try {
    writeSession(session.id, "echo flint-cmd-ok");
    await shell.until("flint-cmd-ok");
  } finally {
    shell.stop();
    closeSession(session.id);
  }
});

test("a real console runs the whole command", async () => {
  const session = await openSession(os.tmpdir(), "powershell");
  if (!session.pty) return;
  const shell = watch(session);
  try {
    writeSession(session.id, "Write-Output flint-pty-ok\r");
    await shell.until("flint-pty-ok", 8000);
    assert.match(shell.text(), /flint-pty-ok/);
  } finally {
    shell.stop();
    closeSession(session.id);
  }
});
