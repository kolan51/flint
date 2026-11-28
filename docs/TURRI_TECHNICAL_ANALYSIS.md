# Turri technical analysis

Date: 2026-11-16 · Method: read-only fetch of public docs (`README.md`, `docs/regenerating.md`,
`docs/skills-and-gates.md`, `docs/sandbox.md`). No Turri code was executed.

Every claim below is marked:
- **[C]** — confirmed from a fetched doc
- **[A]** — assumed / inferred from what the docs say, not directly verified
- **[U]** — unverified (could not be confirmed from what was fetched)

## 1. What Turri is

- MIT-licensed CLI, npm `@turri-dev/cli`, requires Node 22.19+; macOS/Linux/WSL,
  Windows best-effort. **[C]** (README badges)
- Built on the `pi` agent runtime (sessions, tools, multi-provider models) plus
  LangGraph for control flow. **[C]** (skills-and-gates.md)
- Positioning: a *regenerative* coding agent — the human maintains a durable system
  definition (specs, tests, ADRs) in `***plain`; Turri regenerates code from it. **[C]**
- `***plain` is defined at plainlang.org. Its license is **[U]** — not checked.
- Turri ships a separate desktop app (`turri-desktop`) **[C]**, unlike Flint, where
  this capability lands inside the existing Electron app.

## 2. Spec and project layout **[C]**

- The project root is found by walking up from the `***plain` folder until a
  `config.turri.yaml` (or stack variant / legacy `config.yaml` / `plain_modules/`) appears.
- `***plain` contains: definitions, implementation requirements, test requirements,
  functional specs with `# <func-id>` ids, conformance/acceptance scenarios, and links
  to resources that are sha256-hashed.
- Layout: `plain_modules/<module>/{code,tests}`; each module carries a `.turri.json`
  record of *what code/tests were built from which spec*; `.plaingit` keeps per-module
  git history (lineage); `test_scripts/run_unittests_<lang>.sh` and
  `run_conformance_tests_<lang>.sh` are the **only** pass/fail judges (exit 80 = static
  checks failed).
- Adoption of an existing codebase goes through a `base-folder:` setting: the folder is
  **copied once** into the project and recorded in `code/.turri-base.json` **[C]**.

## 3. The regeneration loop **[C]**

1. The harness diffs the module's code-record against the current `***plain`.
2. It plans into jobs via grouping/placement agents: ≤3 specs per "pulse", ≤120 lines
   per job; job kinds: fresh / add / patch / again / delete / mechanical. Pure renames
   are executed by the harness itself, not a model.
3. The coding agent receives tagged prompt sections of the spec only. **It never sees
   test requirements or scenarios.**
4. Repair: ≤20 rounds. The harness re-runs the test scripts after every model turn, and
   only that run counts. The same failure 3 times in a row triggers a fresh, read-only
   debugger on a stronger model; loop detection stops cycles; the harness keeps an
   inventory of test files and **challenges deleted or emptied tests by name**.
5. Review is optional and off by default: a judge-model reviewer, ≤2 reviews, a second
   review goes through an arbiter (uphold/dismiss). **Review never blocks — the tests
   decide.**
6. Conformance is a separate track: a conformance agent writes only under `tests/`
   (code is read-only for it); an explorer agent hands over an interface account (≤3
   attempts, <12k chars); the harness verifies every scenario has a labelled test; a
   judge without a shell decides whether a failure belongs to code, tests, the spec,
   the environment, or the script — environment/script is judged twice before the run
   halts. A failed conformance pulse rolls the whole pulse back.

## 4. Skills, gates, sandbox **[C]**

- A skill's `SKILL.md` declares `allowed-tools` and, under `metadata.gates`, review
  edges: `after: <step>`, `review: {rubric, judges: N independent sessions, quorum:
  all|majority|any, on_fail: retry|escalate|abort, max_retries, judge_tools}`. The gate
  runs as a LangGraph edge: the harness spawns the judges and branches on a structured
  verdict; the model's job is only to produce the artifact.
- Sandbox: per-role read/write fence table; file tools path-check twice (raw argument +
  resolved path, symlinks resolved, `..` globs refused); command pipeline = pre-check
  (exit 126 = refused) → the module's own environment (no keys/tokens/SSH, its own
  HOME/TMPDIR, package caches, git stopped at the module folder) → OS sandbox
  (Seatbelt on macOS / bubblewrap on Linux; **none on Windows**) → post-audit that
  reverts out-of-fence changes. Default command timeout 2 min (kill = exit 124).
  AGENTS.md/CLAUDE.md context injection is disabled for regenerating agents; agents
  may not write `.env`.
- Roles: distinct harness / coding / judge models; the judge runs on the *coding*
  model and the coding agent on the *harness* model ("judge from coding, coding from
  harness") **[A]** — the doc states the split, the mapping phrasing is my shorthand.

## 5. Other machinery **[C]**

- Test advisor (background agent) flags specs that need tests; `/sentinel` is a
  pulse checker; `/halt` stops a run.
- Lineage is the per-module `.plaingit` history, so a regenerated module can be traced
  to the spec revision that produced it.

## 6. Not found (explicitly)

- A "deletion test" as a named, documented experiment: **not in the fetched docs**.
  The closest is the `again` (regenerate-again) job kind. If Flint ships a deletion
  test, it is Flint's own construct, not a Turri import.
- No doc evidence of per-run network egress controls beyond the sandbox pipeline.

## 7. What Flint adopts

| # | Turri idea | Flint adaptation |
|---|------------|------------------|
| 1 | Durable hashed spec as the source of regeneration | Blueprint: plain JSON under `.flint/blueprint/`, canonicalized + sha256, revision-bound approval (no new authoring format) |
| 2 | Per-module record of what was built from what spec | Append-only lineage journal `.flint/lineage.jsonl` over existing git (works in place, no copied `plain_modules`) |
| 3 | Test scripts are the only judge; models never interpret exit codes | Strict verification in `verify.js`: exit-code-only verdicts, harness-owned runner, suite fingerprints before/after, no-op-runner guard |
| 4 | Coding agent never sees test requirements | Regeneration prompts carry spec/acceptance only; checks are run by the harness, results fed back as facts |
| 5 | Identical-failure N times → stop / escalate | Repair loop stops on a repeated failure fingerprint instead of burning attempts on the same deterministic failure |
| 6 | Deleted/emptied tests challenged by name | Suite fingerprint before/after run; a changed/emptied test file marks the report tampered |
| 7 | Per-role fence table, double path check (arg + resolved, symlinks) | `resolveSafe` gains realpath containment; agents get a per-module edit fence for regeneration |
| 8 | Env scrubbing: no keys/tokens/SSH in child environments, own HOME/TMP | Allow-list env for `runCommand`/`startJob`/`runHook`; `FLINT_API_TOKEN` and provider keys never reach a child process |
| 9 | Post-audit reverts out-of-fence changes | Windows has no OS sandbox, so Flint **visibly downgrades**: env scrub + path fence + `.flint/` protection + post-run audit, and says so instead of claiming isolation |
| 10 | Structured verdict as a graph edge, not prose | Reviewer must return a JSON verdict envelope; unparsable = not approved |
| 11 | Review never blocks; tests decide | Same: verification decides completion; review gates flow, never forgives or forces |
| 12 | `base-folder:` adoption | Adoption analyzer classifies an existing repo in place (observed / managed / regenerable / protected) instead of copying it |

## 8. What Flint deliberately does not copy

- **Custom spec format.** `***plain` needs a new authoring format and a parser; that is
  adoption friction Flint will not add. Blueprint is versioned JSON with plain-language
  fields, human-readable in the repo.
- **Windows best-effort with no sandbox.** Flint treats "no OS sandbox" as a visible
  degraded mode (see #9 above), not a silent gap.
- **20-round repair + judge + arbiter + debugger.** Too heavy for a desktop app that
  runs on a user's local model; Flint bounds repair and treats the persistent-failure
  stop as the honest answer.
- **Coding model writes the unit-test script.** That is a trust gap: the model could
  write a runner that passes. Flint's verification runner is owned by the harness/user
  (existing folder-check + detected checks), never by the model being verified.
- **Copy-the-repo adoption.** Flint works in the user's actual folder (worktrees for
  isolation, git for history) instead of moving the codebase into a parallel layout.
- **LangGraph + pi runtime.** Flint stays on plain Node/Express to keep the dependency
  surface of a local-first desktop app small.
- **Separate desktop app.** Everything lands in the existing Flint window.

## 9. Bottom line

Turri's core insight — *the harness owns the loop, the tests are the only judge, the
model only writes artifacts* — is exactly the gap in Flint's current task flow (see
`FLINT_ARCHITECTURE_AUDIT.md`, R1/R3–R5 and 3.3). The differences that matter are
deployment-shape: Flint must be in-place, Windows-honest, model-agnostic, cheap, and
integrated into the existing app. The rest of the FLINT-NEXT architecture follows from
that mapping.
