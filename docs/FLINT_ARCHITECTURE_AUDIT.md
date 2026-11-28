# Flint architecture audit (baseline, pre-FLINT-NEXT)

Date: 2026-11-16 · Branch: `main` @ 385d292 (v0.1.11) · Working tree clean at audit start.

This audit records **confirmed observations** from reading the checkout and running the
baseline. Inferred items are marked *(inferred)*. It is the reference for what Phase Zero
had to fix and for the FLINT-NEXT architecture.

## 1. What Flint is, structurally

- Electron desktop app (`electron/main.js`, 374 lines) spawning the Node backend
  (`server/index.js`, 1782 lines, Express on 127.0.0.1:8787) and loading the Vite/React
  renderer (`src/`, Monaco editor, `src/components/*`).
- Renderer security: `contextIsolation` + `preload.cjs` contextBridge (37 lines); no
  `nodeIntegration` in the renderer.
- Local API auth: boot token at `/api/boot` (localhost same-origin only), then
  `X-Flint-Token`/Bearer on all other `/api/*` (`server/security.js:77-112`). Host/Origin
  validation: `isLocalHost`/`isLocalOrigin` reject non-localhost hosts and foreign origins;
  CORS limited to local origins (`security.js:86-95`).
- State: JSON files under `data/` (`store.js`): `settings.json`, `agents.json`,
  `chats.json`, `projects.json`; per-workspace state under `<workspace>/.flint/`
  (tasks, hooks). Worktree checkouts under `data/worktrees/` (`worktrees.js`).
- Persistence writes are plain `fs.writeFile` — **not atomic** (store.js, tasks.js,
  projects.js). *(Confirmed: no temp+rename, no backup anywhere in `data/` writes.)*

## 2. Runtime flow, request → publication

1. `POST /api/chat` (index.js:956) or `POST /api/tasks/:id/run` (index.js:790).
2. Crew selected: `routeCrew` (modelRouter.js:111) → `pickCrew` (scheduler.js:65).
3. Per role: `runAgentTurn` → `runAgentLoop` (index.js:1566) → `streamChat`
   (providers.js) → tool calls dispatched through `runTool` (tools.js:258) or the
   `assign_work`/`pass_task` delegation paths (index.js:1619-1656), delegated workers
   run in git worktrees (index.js:~1400, `worktrees.js`).
4. File changes land via `commitFile`/`commitDelete` (studio.js) with a per-run journal
   and per-file lease; user keeps/rejects in the dock.
5. Task completion requires a verification report (`tasks.js:160-166`) produced by
   `runVerification` (verify.js:52) running `runCommand` (studio.js) — **in the primary
   workspace**, not an isolated candidate.
6. `publishWorktree` (worktrees.js:127) copies dirty worktree files back into the main
   folder, refusing files dirty in main (conflict) — this is "publication".

## 3. Confirmed defects (Phase Zero input)

### 3.1 Task integrity — `server/tasks.js`

| # | Defect | Evidence |
|---|--------|----------|
| T1 | `updateTask` spreads the whole client patch over the stored task. `PUT /api/tasks/:id` passes `req.body` directly (index.js:737), so a client can set `status` (arbitrary jumps, incl. `completed`), `approval` (fabricated `approvedBy`/`approvedAt`), `verificationReport` (fabricated evidence), `verification.requirePass:false`, `version`, `worktreeId`, `repairAttempts`. | tasks.js:141-153; index.js:733-742 |
| T2 | `createTask` accepts `status` and `verificationReport` from the request body; `shapeTask` accepts any known status string (tasks.js:54), so `POST /api/tasks` can mint an already-`completed` task with a forged report. | tasks.js:132-139, index.js:722-731 |
| T3 | `POST /api/tasks/:id/status` passes the whole body as `extra`; `setTaskStatus` then trusts `extra.verificationReport` when validating `completed` (tasks.js:160-162) → a client completes a task by supplying its own "passing" report in the same request. | index.js:755-764, tasks.js:155-182 |
| T4 | Task id is interpolated into a file path with no validation: `taskPath` = `tasks/<id>.json` (tasks.js:37-39). `getTask` with `id=../../x` reads outside `.flint/tasks/`; `createTask` with a crafted `id` **writes** outside (path traversal read+write). | tasks.js:124-139 |
| T5 | Approval is not bound to content: `approveTask` only stamps `approvedAt/approvedBy` (tasks.js:184-197); later edits never invalidate approval. |
| T6 | Non-atomic writes; corrupted files are silently skipped by `listTasks` (tasks.js:113-120) → data loss, no recovery. No revision number, no optimistic concurrency (two concurrent updates = last-write-wins). |
| T7 | `completed` validation is weak: `!report.failed?.length && report.passed?.length` — one passed check is enough; skipped/unavailable checks do not block. |

### 3.2 Local-only routing — `server/modelRouter.js`, `providers.js`

| # | Defect | Evidence |
|---|--------|----------|
| L1 | `isLocalProvider` is a **substring regex** on the raw baseUrl string (`/127\.0\.0\.1\|localhost\|\[::1\]\|::1/i`, modelRouter.js:17-20). Deceptive hosts pass as local: `http://localhost.evil.com`, `http://evil.com?x=127.0.0.1`, `http://127.0.0.1.nip.io`. |
| L2 | The policy is enforced only in model *selection* (`routeFor` filters/blocks, modelRouter.js:55,80). It is **not enforced at provider invocation**: `streamChat`/`completeText`/`probeProvider` (providers.js) never check it. Any code path that picks a provider directly (delegated workers, follow-me, inline, chat) can call a remote provider while `local_only` is on. |
| L3 | `pickCrew`'s fallback (`byRole[job]`, scheduler.js:78) picks the first agent whose *name* matches the role **without** the locality filter → in `local_only` mode a blocked pin falls through to a remote-named agent and is invoked. |
| L4 | `webFetch` (studio.js:603) uses `redirect: "follow"` with no destination policy → an agent-directed fetch can be redirected to any external (or metadata) address. In local-only mode this is an unintended network path. |

### 3.3 Verification integrity — `server/verify.js`

- Report has no binding to the task, the approved spec revision, or the candidate
  revision (no commit/manifest), no check-definition fingerprint, no runner
  configuration/environment record, no per-check status taxonomy beyond
  passed/failed/skipped/unavailable (timeout/cancelled indistinguishable from skipped).
- An exit code 0 is treated as "pass" with no check that tests actually ran (an empty
  or all-skipped suite passes). The implementer can make `npm test` a no-op by editing
  `package.json` scripts (it can edit any workspace file, see 3.4).
- `runVerification` runs in the **primary workspace**; there is no candidate-revision
  isolation and no before/after fingerprint of the test suite/runner.

### 3.4 Security & permissions — `server/tools.js`, `studio.js`, `workspace.js`, `hooks.js`, `mcp.js`

| # | Defect | Evidence |
|---|--------|----------|
| S1 | Role gating is mostly *advisory*: tool **lists** are shape-filtered (`toolsFor`, tools.js:231-243; reviewer shape has no run_command/edit — good) and `runTool` blocks writes only when `ctx.mode === "plan"` (tools.js:260-262). A verifier with `shape: "verify"` *is* blocked from edits by its tool list, but the only runtime gate is the plan-mode check; a future or mis-shaped role that advertises write tools gets them executed. The implementer (mode `act`) can edit **any** workspace file, including `.flint/tasks/*.json` (task records/evidence), `.flint/hooks/*`, `package.json`, and the test files themselves → forge evidence, disable checks, plant hooks. |
| S2 | Reply-generated patches (`applyReplyText` → `landReply`, index.js:1578-1585) run only in `act` mode, i.e. for implementer-class agents; they pass through the same `commitFile` path, so S1 applies to them too. |
| S3 | `runCommand`/`startJob` (studio.js) spawn with `shell: true` and **inherit the full process environment**, including `FLINT_API_TOKEN` and any provider keys the user put in the environment; an agent command can `echo` them. No secret scrubbing. |
| S4 | `resolveSafe` (workspace.js:7-15) is lexical only — a **symlink** inside the workspace pointing outside passes, so edits/reads can escape through it. No realpath validation. |
| S5 | `runHook` (hooks.js:5-42) executes whatever scripts exist in `<workspace>/.flint/hooks/` on events, with the full environment, 8 s timeout. A repository (or an agent that can write `.flint/`, per S1) can plant hook scripts → repo-poisoning/RCE on next command/edit event. |
| S6 | MCP: `openClient` (mcp.js) spawns user-configured commands with the full environment. This is user-configured (lower severity, user consent implied) but un-sandboxed. *(Documented limitation, not silently mitigated.)* |
| S7 | `guardApi` token comparison is `===` (not constant-time) and the token is accepted in the query string (`security.js:62-75`) — minor; logged-query leakage risk. |

### 3.5 Scheduler reliability — `server/scheduler.js`

- **R1** The reviewer verdict is free prose: the prompt asks for "Approve or Needs work"
  (scheduler.js:61) but the reply is stored and **never parsed**; the flow always ends
  in `setTaskStatus(…, "review")` (scheduler.js:281). A failed reviewer gate has no
  effect.
- **R2** No duplicate-run protection: two concurrent `POST /api/tasks/:id/run` for the
  same task both execute (no in-flight lock).
- **R3** No persistence of in-flight orchestration: a crash mid-run leaves the task in
  `implementing`/`verifying` with no record of what was in flight; restart recovery is
  ad-hoc (status only).
- **R4** No per-agent-turn timeout in the crew flow (only the request-disconnect
  signal); a hung provider stream can pin a task.
- **R5** Repair loop is bounded (MAX_REPAIR=2) but does not distinguish persistent from
  transient failures: the same deterministically-failing check is re-run on every
  repair attempt.
- **R6** `runAgentLoop` itself caps at 8 turns (index.js:1572) — good — but tool *errors*
  are returned to the model as text and execution continues, which is fine, except the
  same 8-turn budget applies even when the only failure is a blocked tool (no
  early-exit on repeated identical blocked calls).

### 3.6 Frontend (observed, low-risk)

- `src/components/TasksBoard.jsx` (9.8 KB) renders tasks with status, plan, acceptance,
  crew, verification report, activity. No evidence of client-side trust of privileged
  fields beyond displaying them.
- `store.jsx`/`appContext.js` hold app state; chat is the primary surface.

## 4. Baseline results (measured)

- `npm test` → `node --test server/gaps.test.js`: **26/26 pass** (0.1.11).
- `npm run build` → vite build succeeds (~50 s); only pre-existing chunk-size warnings.
- No other test files exist; `benchmarks/run.mjs` runs a deterministic calculator-fix
  fixture (`benchmarks/fixtures/calc-bug`) — infrastructure check, **not** a live-model
  coding benchmark (confirmed by reading `benchmarks/run.mjs` and the fixture).

## 5. Security posture summary

Good: localhost-only API, boot-token flow, CORS/Origin/Host validation, worktree-based
delegation, per-file leases, command approval gates (`commands.js` exact/prefix match),
8-turn agent cap, read-only tool shapes for reviewer/verifier.

Weak (fix targets for Phase Zero, in priority order):

1. Privileged-field injection through task endpoints (T1-T3).
2. Task id path traversal (T4).
3. Local-only policy not enforced at invocation, substring host matching (L1-L3).
4. Agent-writable `.flint/` state: evidence/hook forgery (S1, S5).
5. Environment leakage into spawned commands (S3); symlink escape (S4);
   redirect-following webFetch (L4).
6. Unbound, non-fingerprinted verification (3.3).
7. Non-atomic persistence, no concurrency control (T6).
8. Unparsed reviewer verdict, no run idempotency/turn timeouts (R1-R4).

None of the mitigations added in Phase Zero weaken the existing user-facing behavior:
the same workflows (propose → approve → run crew → verify → review → complete) keep
working; the changes only remove the forgery paths and make failures honest.
