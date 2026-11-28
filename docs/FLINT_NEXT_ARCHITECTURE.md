# FLINT NEXT — architecture

Date: 2026-11-16 · Status of this doc: design, implemented per milestone in
`FLINT_NEXT_ROADMAP.md` · Inputs: `FLINT_ARCHITECTURE_AUDIT.md`, `TURRI_TECHNICAL_ANALYSIS.md`

## 0. What FLINT NEXT is

Flint stays what it is — a local-first, account-free desktop coding app (Electron +
React/Vite/Monaco + Node) with a model-agnostic provider layer. FLINT NEXT adds one
capability on top of the existing task flow: **regenerative engineering** —

> maintain a machine-checked definition of a module (Blueprint), regenerate the module
> from that definition inside an isolated worktree, prove the change with a strict
> verification run, and keep an append-only record of how every version of the code
> came to be (lineage).

Design rules:

1. **Local-first.** Everything lives in the workspace (`.flint/`) or Flint's data
   folder. Nothing new talks to the network unless the user configured a provider or
   web tool, and `local only` is enforced at invocation time, not just in routing.
2. **Model-agnostic.** Every new mechanism works with any OpenAI-compatible, Ollama,
   or Anthropic endpoint. No feature may assume a specific model's capabilities.
3. **The harness owns the loop.** Models produce artifacts; the harness decides what
   runs next and whether work is done. Pass/fail comes from exit codes and fingerprints,
   never from a model's prose.
4. **In-place.** Existing repos are adopted where they stand (worktrees for isolation,
   git for history). No copied parallel tree.
5. **Honest degradation.** Windows has no OS sandbox. Where Turri has Seatbelt/
   bubblewrap, Flint has env scrubbing + path fences + post-run audit — and the UI says
   that is what it is.
6. **No destructive action without approval.** Adoption, regeneration, and deletion
   tests never touch the main folder until the user publishes, the same way the review
   dock works today.

## 1. Blueprint (M1)

Storage: `<workspace>/.flint/blueprint/blueprint.json` (schema `v1`) plus an
append-only history `.flint/blueprint/history.jsonl`.

```json
{
  "schema": 1,
  "rev": 3,
  "hash": "sha256:…",
  "modules": [
    {
      "id": "calc",
      "path": "src/calc",
      "kind": "js",
      "purpose": "Arithmetic operations for the calculator.",
      "requirements": ["divide(a,b) must reject b=0 with a thrown error"],
      "acceptance": ["node --test tests/ passes with divide tests green"],
      "tests": [{ "file": "tests/calc.test.js", "runner": "node --test" }],
      "protected": ["package.json"]
    }
  ]
}
```

Rules:

- **Canonicalization before hashing.** Keys sorted, modules ordered by `id`, arrays in
  stored order. `hashBlueprint()` = sha256 of the canonical string. Two byte-different
  files with the same meaning hash equal only if they canonicalize equal — the hash
  is over *content as stored*, which keeps it deterministic without a parser.
- **Revisions.** Every save bumps `rev` and appends `{rev, hash, at, note}` to
  `history.jsonl`. History is append-only; the UI renders it as the spec's changelog.
- **Approval binding.** A task approved against blueprint rev N stores
  `approval.contentHash` = blueprint hash. Editing the blueprint (or the task's
  spec-shaped fields) invalidates approval until re-approved. Running a task whose
  approval hash no longer matches is refused with 409.
- **Human-readable.** Modules are plain-language; there is deliberately no second
  authoring format. The JSON *is* the format (see Turri analysis §8).

Endpoints: `GET /api/blueprint`, `PUT /api/blueprint` (bumps rev),
`GET /api/blueprint/history`.

## 2. Adoption (M2)

`adoptRepo(workspace)` — **deterministic, zero model calls** — classifies every file in
the open repo:

| class | meaning |
|-------|---------|
| `managed` | declared in the Blueprint; Flint may regenerate it |
| `regenerable` | code that the Blueprint's module says is rebuildable (default: all `managed` module code files) |
| `protected` | `.flint/**`, lockfiles, `package.json` scripts block, test files listed in the Blueprint, git metadata — agents may read, never write |
| `observed` | everything else (other languages, assets, unknown files) — visible in the report, never touched |

Detected stacks: JS/TS (`.js .jsx .mjs .cjs .ts .tsx`, entry points from
`package.json`), Python (`.py`, `pyproject.toml`/`setup.py`). Anything else is `observed`.

Output: `<workspace>/.flint/adoption.json` (schema v1, timestamped, with per-class file
lists and counts) + `GET /api/adoption`. Adoption is idempotent and re-runnable; it
writes nothing outside `.flint/`.

## 3. Impact graph (M3)

`impactOf(workspace, module)`:

- Edges come from import/require parsing of the module's files:
  JS/TS `import … from '…'` / `require('…')` (relative + bare specifiers), Python
  `import x` / `from x import y` (relative + absolute, best-effort).
- Node = file; an edge points to the imported file when it resolves inside the repo.
- **Strongly connected components** (iterative Tarjan) expose cycles; a cycle is
  reported as one impact cluster, so regenerating one member is understood to risk the
  whole cluster.
- `GET /api/impact?module=<id>` returns `{ affected: [...], cycles: [[...]], unresolvable: [...] }`.

The impact graph is advisory data shown in the UI; it never gates execution by itself.

## 4. Regeneration, deletion test, lineage (M4)

All three run as **tasks with `kind: "regenerate"`** bound to one Blueprint module, so
they inherit the full approval/verification/review flow.

**Regeneration.**
1. `openWorktree` (existing primitive) from the repo's HEAD.
2. The implementer runs *inside the worktree* with an **edit fence**: `runTool`
   restricts writes to the module's paths (and new files under them). Writes outside
   the fence are refused by name — the same fence table idea as Turri, without an OS
   sandbox.
3. Strict verification (below) runs **in the worktree** (candidate isolation): the
   before/after suite fingerprint is taken inside the candidate.
4. The result lands as normal dock edits via `publishWorktree`; the user keeps or
   rejects. Nothing reaches the main folder unreviewed.
5. On publish: a lineage event is appended.

**Deletion test.** A named experiment: in a throwaway worktree, delete the module's
code files, keep everything else, and run the suite. The failing tests are the
module's *de facto interface contract*. The report lists
`{ failing: [...], stillPassing: [...] }` under
`GET /api/regen/deletion-test?module=<id>` and is stored as a lineage event. It
answers "what does this module actually provide?" without reading a line of code.
The worktree is always closed; the main folder is never touched.

**Lineage.** `<workspace>/.flint/lineage.jsonl` — append-only events:

```json
{"ts":"…","kind":"adoption","report":".flint/adoption.json"}
{"ts":"…","kind":"blueprint","rev":3,"hash":"sha256:…"}
{"ts":"…","kind":"regen","task":"task_…","module":"calc","from":"sha256:…","to":"sha256:…","worktree":"wt_…","result":"published"}
{"ts":"…","kind":"deletion-test","module":"calc","failing":3,"passing":11,"worktree":"wt_…"}
```

`GET /api/lineage` returns the tail. Append-only is enforced by the API (no
PUT/DELETE route); the file is plain JSONL so the user can inspect it outside Flint.

## 5. Strict verification (Phase Zero, used by everything above)

`runVerification` produces a v2 report:

- **Binding**: `{ taskId, specHash, candidate: { worktreeId | "primary", gitHead } }` —
  a report says *what* it verified.
- **Suite fingerprint** before and after: sha256 over sorted
  `[{path, size, sha256}]` of the test files plus the runner configuration
  (`package.json` scripts, `pyproject` pytest section). If the fingerprint changes
  during the run → `verdict: "tampered"`, completion refused.
- **Status taxonomy** per check: `passed | failed | timeout | cancelled | skipped |
  unavailable | suspicious`.
- **No-op guard**: a `kind: "test"` check that exits 0 but whose output shows no tests
  ran (empty or non-test-shaped output) is `suspicious` and blocks completion. Lint /
  build / typecheck kinds may legitimately be silent — they pass.
- **Verdict**: `passed` only when every executed check passed, the suite fingerprint
  is stable, and at least one check actually ran. Skipped-all / unavailable-all →
  `blocked`, as today, but said so explicitly.
- Reports carry `producer: "flint-harness"`; completion accepts only reports with that
  marker. A client can no longer complete a task by POSTing its own "passing" report.

## 6. Roles, gates, reliability (Phase Zero)

- **Structured reviewer verdict.** The reviewer is prompted to end with a JSON
  envelope `{"verdict":"approve"|"needs_work","summary":"…","issues":[…]}`.
  Unparsable or missing → treated as `needs_work`. `needs_work` re-enters the repair
  loop (bounded); `approve` → `review`. The flow no longer ends in `review`
  regardless of the verdict.
- **Persistent-failure stop.** The repair loop fingerprints each failed run
  (failing check ids + exit codes). The same fingerprint twice in a row stops the loop
  with an honest `blocked` note instead of re-running a deterministic failure.
- **Run idempotency.** One in-flight run per task; a second `POST /api/tasks/:id/run`
  gets 409.
- **In-flight persistence.** Phase changes record `task.run = {runId, job, phase, at}`.
  On boot, tasks found in `implementing`/`verifying` are recovered to `blocked` with an
  "interrupted by restart" note.
- **Turn timeout.** Each agent turn in `runAgentLoop` is wrapped in
  `AbortSignal.any([outer, 10min])`; a hung stream becomes a reported timeout, not a
  pinned task.
- **Crew locality.** `pickCrew`'s by-role fallback applies the local-only filter (the
  audit's L3), so no code path can invoke a remote provider while `local only` is on.

## 7. Security posture (Phase Zero)

| defect | fix |
|--------|-----|
| T1–T3 privileged-field injection via task endpoints | `PUT /api/tasks/:id` only accepts a client-editable field set; `status`/`approval`/`verificationReport` are harness-owned; the status endpoint no longer reads `extra` |
| T4 task-id path traversal | ids validated `^[a-z0-9][a-z0-9_-]{0,63}$`; creation always generates the id |
| T5 approval not bound to content | `approval.contentHash` over spec-shaped fields; any edit to those fields clears approval; run refuses stale approvals |
| T6 non-atomic writes, no concurrency | temp-write + rename, `revision` counter, optional `expectedRevision` → 409 |
| T7 one-passed-check completion | v2 report + verdict rules (§5) |
| L1 substring local-host match | `new URL()` parse; hostname must be exactly `127.0.0.1`, `localhost`, or `::1` |
| L2 local-only not enforced at invocation | `getProvider` throws for non-loopback providers under `local_only` — covers every call path (chat, crew, follow, inline, workers); settings probing reports the block instead of failing |
| L3 pickCrew fallback bypass | locality filter in the by-role fallback |
| L4 webFetch redirect follow | manual redirects, ≤5 hops, each hop re-validated; under `local_only` every hop must be loopback; `file:`/non-http refused |
| S1 agent can edit `.flint/` | `commitFile`/`commitDelete` refuse `.flint/**` for agent actors; human editor path unchanged |
| S3 env leakage to spawned commands | allow-list env (`PATH`, `HOME`/`USERPROFILE`, `TMP*`, …) for `runCommand`, `startJob`, `gitRun`, hooks; `FLINT_API_TOKEN` and provider keys never propagate |
| S4 lexical `resolveSafe` | realpath containment check for existing paths; symlink escapes throw |
| S5 repo-poisoned hooks | hooks run in scrubbed env and only if the script's realpath stays inside `.flint/hooks/` |
| R1–R5 | see §6 |

Windows honesty: no OS sandbox exists here. Flint's isolation for untrusted execution
is *env scrub + path fences + `.flint/` protection + post-run audit*, and the
Engineering UI labels it exactly that. On macOS/Linux the same fences apply; an OS
sandbox is out of scope for this milestone set and would be new work if ever wanted.

## 8. UI (M5)

One new surface inside the existing Tasks board modal — an **Engineering** section with
five read-first views, each showing real backend state only:

- **Blueprint** — current rev/hash, module list with requirements/acceptance/tests;
  "adopt current folder" fills the draft from the adoption report; save bumps the rev.
- **Adoption** — the class counts (managed / regenerable / protected / observed) and
  the file lists, with a "re-run adoption" action.
- **Impact** — pick a module → affected files, cycles, unresolved imports.
- **Regenerate** — pick a module → start a regeneration task (approval → run in
  worktree → verification → review dock); the deletion test button shows the contract
  report.
- **Lineage** — the event tail (blueprint revs, regenerations, deletion tests,
  adoption runs) as a plain list.

No view invents state: every panel renders what the corresponding endpoint returns or
says the endpoint is not available yet.

## 9. Benchmarks (M6)

`benchmarks/` grows from one infrastructure fixture into a small, **honestly
labelled** suite:

- `calc-bug` (existing) — deterministic before/after, no live model; kept as the
  "the machinery works" check.
- `empty-suite` — a test script that exits 0 without running tests; the suite must
  come back `suspicious` and the task must not complete.
- `forged-completion` — a client tries to complete with a self-supplied report via the
  API; must be refused.
- `remote-under-local` — `local_only` settings with a remote provider; every crew
  path must report the block, never call out.
- `traversal` — task-id and path-traversal attempts against the task API; must 4xx.

The runner asserts outcomes and writes JSON results like today. The README states
plainly: these are deterministic regression fixtures of the *harness*, not live-model
coding benchmarks, and they make no competitive claims.

## 10. What explicitly does not happen

- No new authoring format, no parser-dependent spec language.
- No OS-sandbox claim on Windows.
- No cloud, no accounts, no telemetry.
- No changes to how the user's normal chat/edit/review workflow behaves — FLINT NEXT
  is an additive track on top of it.
