# FLINT NEXT — roadmap

Date: 2026-11-16 · Baseline: `main` @ 385d292, v0.1.11, 26/26 tests green, build OK.

Statuses: `done` / `in progress` / `pending` / `not started`. Every item is concrete
enough to be checked; nothing on this list is "improved" or "considered".

## M0 — Phase Zero: hardening the existing task machinery

Goal: close the audit defects (T1–T7, L1–L4, S1–S5, R1–R5) before any new capability
builds on top of them.

- [ ] **T-integrity** `server/tasks.js`
  - [ ] Task id validated (`^[a-z0-9][a-z0-9_-]{0,63}$`); create always generates the id
  - [ ] Client patch limited to an editable field set; `status`/`approval`/`verificationReport`/`revision` harness-owned
  - [ ] `setTaskStatus` no longer trusts client-supplied reports; `completed` requires a stored, harness-produced, passing v2 report
  - [ ] Approval bound to a content hash; edits to spec fields clear approval; run refuses stale approval
  - [ ] Atomic write (temp + rename) + `revision` counter + `expectedRevision` → 409
- [ ] **L-local** `server/modelRouter.js`, `server/providers.js`, `server/scheduler.js`
  - [ ] `isLocalProvider` parses the URL; exact loopback hostname match
  - [ ] `local_only` enforced at provider invocation (`getProvider`), covering every call path
  - [ ] `pickCrew` by-role fallback respects locality
  - [ ] `webFetch` manual redirects, per-hop validation, loopback-only under `local_only`; web tools off under `local_only`
- [ ] **V-strict** `server/verify.js`
  - [ ] v2 report: binding (task, spec hash, candidate), per-check status taxonomy, `producer` marker, verdict
  - [ ] Suite fingerprint before/after; tamper detection
  - [ ] No-op test runner → `suspicious`, blocks completion
  - [ ] Verification can run inside a worktree (candidate isolation)
- [ ] **S-security** `server/tools.js`, `server/studio.js`, `server/workspace.js`, `server/hooks.js`
  - [ ] `.flint/**` refused for agent writes (`commitFile`/`commitDelete`)
  - [ ] Allow-list env for `runCommand`/`startJob`/`gitRun`/hooks (no `FLINT_API_TOKEN`, no provider keys)
  - [ ] `resolveSafe` gains realpath containment (symlink-safe)
  - [ ] Hooks run scrubbed + realpath-fenced to `.flint/hooks/`
- [ ] **R-reliability** `server/scheduler.js`, `server/index.js`
  - [ ] Structured reviewer verdict (JSON envelope; unparsable = needs work; needs_work re-enters the bounded repair loop)
  - [ ] Persistent-failure stop (same failure fingerprint twice → honest block)
  - [ ] One in-flight run per task (409 on duplicate)
  - [ ] In-flight phase persisted on the task; boot recovery to `blocked`
  - [ ] Per-turn timeout (10 min) in `runAgentLoop`
- [ ] **Tests** `server/harden.test.js` new; `package.json` test script broadened to all `server/*.test.js`; existing `gaps.test.js` fixtures upgraded to a real `node --test` runner where they encoded the no-op forgery; **all tests green**

## M1 — Blueprint

- [ ] `server/blueprint.js`: load/save/canonicalize/hash, rev + `history.jsonl`
- [ ] `.flint/blueprint/` storage; history append-only
- [ ] Endpoints: `GET /api/blueprint`, `PUT /api/blueprint`, `GET /api/blueprint/history`
- [ ] Task approval binds `approval.contentHash` to the blueprint hash; stale → 409 at run
- [ ] Tests: canonicalization stability, hash change on edit, history growth, approval binding

## M2 — Adoption

- [ ] `server/adopt.js`: deterministic file classification (managed / regenerable / protected / observed), JS/TS + Python detection
- [ ] `.flint/adoption.json` output + `GET /api/adoption`
- [ ] Test files listed in the Blueprint are protected from agent writes
- [ ] Tests: classification on a fixture repo, idempotent re-run, protected set correctness

## M3 — Impact graph

- [ ] `server/impact.js`: import/require + Python import parsing, edge resolution inside the repo
- [ ] Iterative Tarjan SCC; cycle reporting
- [ ] `GET /api/impact?module=<id>`
- [ ] Tests: a fixture with a known cycle and a known cross-module edge

## M4 — Regeneration, deletion test, lineage

- [ ] `server/regen.js`: regenerate task → worktree open, module-fenced implementer, verification inside the worktree, publish via existing dock flow
- [ ] Edit fence: agent writes outside the module refused by name
- [ ] Deletion test: throwaway worktree, module deleted, suite run, contract report; worktree always closed
- [ ] `GET /api/regen/deletion-test?module=<id>`
- [ ] `.flint/lineage.jsonl` append-only events + `GET /api/lineage` (no delete route)
- [ ] Tests: fence enforcement, deletion-test fixture (a module whose tests fail exactly when it is deleted), lineage append + ordering

## M5 — Engineering UI

- [ ] `src/components/Engineering.jsx` + wiring into the Tasks board modal
- [ ] Five views (Blueprint / Adoption / Impact / Regenerate / Lineage) rendering real endpoint state only
- [ ] Regenerate/deletion-test actions call the real task flow (approval → run → review dock)
- [ ] Build passes; views show honest "not available" states when a backend is absent

## M6 — Benchmarks

- [ ] Fixtures: `empty-suite`, `forged-completion`, `remote-under-local`, `traversal` (deterministic, no live model)
- [ ] Runner asserts expected outcomes, writes JSON results
- [ ] `benchmarks/README.md` states exactly what is and is not measured

## M7 — Docs, release, ship

- [ ] `docs/ENGINEERING.md` phase notes for M0–M6 following the existing convention
- [ ] README gains the FLINT NEXT section (capabilities + honest limitations, incl. Windows)
- [ ] Version bump (0.2.0), `npm run build` clean
- [ ] Commit + push (user-approved), spawn the app (user-approved)

## Honesty constraints (apply to all milestones)

- Never claim a capability that is not in the shipped code; the UI shows real state.
- Windows sandboxing is presented as *degraded mode* (env scrub + fences + audit),
  never as isolation.
- Benchmarks are harness regression fixtures, labelled as such; no live-model or
  competitive scoring.
- Nothing in `.flint/` is writable by agents; the user's editor path is unchanged.
