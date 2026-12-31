---
title: Contributing and Quality Gates
nav_title: Contributing
description: Local setup, impact checks, quality gates, testing requirements, and the PR workflow.
order: 14
---

# Contributing and Quality Gates

This guide covers local setup, development, and module validation, plus PR gates and full sweeps on GitHub Actions. The goal is to help maintainers and contributors use candidate-specific evidence to answer: did this change break the core Coding Agent workflow?

Follow the [root AGENTS.md](https://github.com/LiuGuangHS/EchoFlow-AgentMates/blob/main/AGENTS.md) for shared working, authorization, safety, and verification rules, and [DESIGN.md](https://github.com/LiuGuangHS/EchoFlow-AgentMates/blob/main/DESIGN.md) for desktop design. See [Execution, data, and trust boundaries](./execution-boundaries.md) for durable rules on product capabilities, execution binding, persistence, and external input. This page owns the check workflow and test design; task progress, audit lists, and temporary validation records are not published as implemented architecture.

## Setup

Before verification, the operator must perform a preflight: read the expected Bun version from root `package.json`'s `packageManager`, record the executable actually resolved and its version, and check that nested processes launched from the repository resolve the same version; checking a shell alias alone is insufficient. Real binaries installed by version managers are valid; do not reject `mise` / `asdf` directory names. Preserve platform tool paths needed by the selected lanes and test-specific PATH fixtures rather than blindly clearing PATH. Check Node, Rust toolchains, and caches only when selected lanes need them.

Dependency installation and tool/cache preparation require explicit setup within authorized scope and may need the network; deterministic check execution must not implicitly download missing tools or auto-grant trust. The existing `check:docs` command includes a declared isolated dependency install; distinguish that preparation from the subsequent deterministic build and checks. Report missing prerequisites as `blocked` / `not run` in the handoff with the required setup; automation failures must still exit nonzero, not report success. A common preflight covering every verification entrypoint is not currently implemented; these are operator requirements, not newly enforced checks.

To reproduce CI, use the repository's pinned Bun version to run `bun install --frozen-lockfile` at the root. Repeat the command in `desktop/` or `adapters/` when working in those directories. `check:adapters` needs dependencies from both the root and `adapters/`. The QQ connection test starts the real entrypoint, which loads the root project's storage code and `lodash-es/memoize.js`.

CI prepares dependencies in the root, `desktop/` and `adapters/` for the regular `check:server` shards, `check:desktop` and `check:native`. The server and native jobs also run `npm --prefix harness ci`. The desktop build and native packaging export the mobile H5 app. Obtain authorization before preparing dependencies in `mobile/`.

Selected harness checks also require Node `>= 24.9.0` and separate dependency preparation with `npm --prefix harness ci` using its independent lockfile (network may be needed). After preparation, run `npm --prefix harness test` (existing Bun scheduling does not change the Node runtime) and the separate `bun run audit:harness`; required audit failures must propagate. `bun run check:harness` includes installation and the suite, not the audit. See the [harness toolchain guide](https://github.com/LiuGuangHS/EchoFlow-AgentMates/blob/main/harness/README.md#工具链).

Before your first desktop development run or `check:native`, run `bun run prepare:cloudflared` from `desktop/`. It downloads the pinned official connector, verifies SHA-256, and stages it in the Git-ignored local cache; distributed apps already include it. Native checks only validate and use that cache and do not download it. Cross-platform builds can select a target with `--target-triple`.

Downloads show progress, allow up to 10 minutes per attempt, stop after 60 seconds without progress, and make at most 3 attempts for transient network failures. Build commands use the terminal's `HTTPS_PROXY` / `https_proxy`, not the desktop app's proxy settings. Set your HTTP proxy in the same terminal if needed, for example:

```bash
HTTPS_PROXY=http://127.0.0.1:7890 bun run prepare:cloudflared
```

Replace the example with your proxy address. If this network cannot download the file, download the matching version and platform asset from the official URL in the error, then import it with `ECHOFLOW_CLOUDFLARED_ARCHIVE=/absolute/path/to/asset bun run prepare:cloudflared`. Offline imports still require the pinned SHA-256; other versions and unverified executables are rejected.

Do not commit local artifacts such as `artifacts/quality-runs/`, `node_modules/`, or `desktop/node_modules/`.

## Gate Tiers

| Tier | Trigger | What runs | Constraint |
| --- | --- | --- | --- |
| Local | manual | Focused regression tests and required checks, plus any missing cross-module coverage | On WSL, do not recreate the GitHub Actions full sweep one module at a time |
| PR gate and main checks | `pull_request` and every push to `main` | The deterministic lanes the impact report selects, including `check:agent-flow` and `check:agent-e2e`; coverage is reported, not blocking | no model, no provider, no secret, runs on an untrusted fork |
| Full sweep | Release candidates call `nightly-quality.yml`, also available by manual dispatch | The workflow's configured deterministic checks without path selection, separate macOS Swift checks, and module-graph health; includes `check:release-surface` and `check:desktop-ui-smoke` | no model, no secret; manual `skip_coverage` defaults off, and UI smoke explicitly skips missing dependencies |
| Release | maintainer-run `bun run quality:release -- --allow-live --provider-model <selector>:main` | PR checks, baseline catalog/live, native and current-platform packaging smoke; the full sweep runs separately, not all of its checks are automatically included | live models require explicit maintainer authorization; this is not the publication workflow |

Use `nightly-quality.yml` for manual full sweeps; the former `push-quality.yml` entrypoint is retired, while local `quality:push` semantics are unchanged. PRs select checks by impact. Release checks and the full sweep together cover the release candidate. Live models are reserved for releases and maintainer-run smoke with explicit quota authorization; ordinary contributors need no provider to run the PR tier.

## AI Coding Agent Fix Loop

Use the delivery scope defined in the [root rules](https://github.com/LiuGuangHS/EchoFlow-AgentMates/blob/main/AGENTS.md). Verify ordinary fixes locally. A commit ends locally. For a push, designated maintainers review all outgoing commits, fast-forward `main` and verify the remote SHA. Other contributors push to a topic branch or fork. Full delivery includes following CI and fixing failures introduced by the change. Reuse the task branch and PR when a PR is requested. Publication requires separate authorization.

### PR Workflow

1. For a requested PR, confirm the target branch and the existing authorization. Use an authorized product branch such as `fix/session-reconnect` when needed.
2. Name the surface (`desktop`, `mobile`, `server`, `adapter`, `native`, `docs`, `provider/runtime`, `agent-loop`, or `release`), add regressions under the [Feature Quality Contract](#feature-quality-contract), and make the smallest fix.
3. On WSL, run the tests that cover the change. Use the [impact report](#path-aware-pr-checks) to select additional checks when the change crosses module boundaries. If live or release evidence is needed, meet the dedicated [Baseline](#live-model-baseline) or [Release](#release-gate) prerequisites.
4. Record the candidate, commands, summaries, report paths, and gaps under [Evidence and Failure Diagnosis](#evidence-and-failure-diagnosis). Use the [PR template](https://github.com/LiuGuangHS/EchoFlow-AgentMates/blob/main/.github/pull_request_template.md) for user impact, changed files, tests added, coverage/E2E/live reports or blockers, and remaining risks; then perform authorized commit, push, and PR operations.
5. Check the Actions results for the PR. Record local verification and the candidate CI verdict separately.

A passed PR gate requires an Actions run link for the full candidate SHA, the final `pr-quality-gate` result, and selected job results; record how the tested checkout/merge SHA maps to PR head/base. An uncommitted worktree, later edits, or another SHA cannot reuse an old green CI result; use `not run` / pending when no corresponding run exists. Qualify full validation with its scope and Actions evidence. Nightly proves only the deterministic full sweep for its SHA, not the PR gate or release live checks, per-platform artifacts, installation/upgrades, or publication acceptance.

### Path-Aware PR Checks

```bash
bun run check:impact
```

`scripts/pr/change-policy.ts` builds the local, PR and main check plans. In `bun run check:impact --json`, `checks` records selection and `selectedBy` gives the reason. Changed paths (`path`) determine areas and approvals. Importers (`importer`) can add checks, such as `check:native` for an Electron consumer of a renderer utility. A graph failure (`fallback`) selects all product surfaces. Local branch checks include commits, staged, unstaged and untracked paths. An explicit `PR_BASE_REF` must resolve. Renames retain both paths. Deleted tests select checks but cannot satisfy a regression requirement.

When local policy needs an exception decision but lacks a trusted PR author and base branch CODEOWNERS, keep it `blocked`; missing context does not prove approval is missing. Never infer identity from `git user` or worktree CODEOWNERS, fabricate labels, or use `ALLOW_*` bypasses. Preserve technical results and wait for verifiable PR/base context.

### Area-Specific Checks

Use `bun run check:impact --files path1,path2` to preview one task. Before delivery, the owner runs `bun run check:impact` on the full diff. On WSL, reuse valid evidence, run focused regressions and required checks, and cover any remaining cross-module gaps. After a fix, rerun only affected cases. Reserve entire module suites and full builds for required checks or an explicit user request. Mark outstanding checks as pending CI.

On WSL, `check:types`, `check:desktop`, `check:server`, `check:mobile`, `check:coverage`, `check:pr`, `quality:gate` and the desktop `electron:package:dir` use `flock` to queue across worktrees for the same user and distribution. Press Ctrl+C to cancel a wait. For other heavy jobs, use `bun run wsl:heavy <command> [args...]`, for example `bun run wsl:heavy bun run check:native`. Run focused tests and impact previews directly. For public documentation text or link edits, start with `npm --prefix site run check:docs`.

See [local-checks.ts](https://github.com/LiuGuangHS/EchoFlow-AgentMates/blob/main/scripts/pr/local-checks.ts) for the command mapping, the root [package.json](https://github.com/LiuGuangHS/EchoFlow-AgentMates/blob/main/package.json) for script definitions and [modes.ts](https://github.com/LiuGuangHS/EchoFlow-AgentMates/blob/main/scripts/quality-gate/modes.ts) for the checks in each mode. Once policy permits execution, `bun run check:pr` runs the selected commands and skips coverage.

When a changed file or an importer matches `src/server/services/localIndex/` or `scripts/perf/local-index-*`, `checks.localIndex` selects `bun run check:local-index`. A separate process verifies indexed reads and incremental updates against 10,000 synthetic sessions. The index tests in `check:policy` cover only the lightweight corpus.

On PRs and pushes to main, `policy-enforcement` runs the separate index check when `local_index_checks` is true. Nightly runs `bun test ./scripts/perf/local-index-acceptance.test.ts` directly so it also works with older candidates that include the test but predate the `check:local-index` script.

Persistence changes require `bun run check:persistence-upgrade`. For Electron, sidecar or packaging changes, run the impact-selected `check:native` to cover the native host. Mobile `check:mobile` includes type checks, lint, tests and an offline H5 export. Native behavior requires device evidence.

### Optional Root TypeScript Comparison

The root `tsconfig.json` checks the CLI, server, harness and imported sources from other projects in one program. `check:policy` tests the comparison tool itself. The nightly `type-diagnostics` step compares the candidate with its first parent, `HEAD^1`. The report in `artifacts/type-diagnostics.log` is advisory. Nightly skips this diagnostic for older release candidates that lack the comparison script.

The root, IM adapters and desktop projects use the root TypeScript 7.1.2 compiler with separate configurations. `check:adapters` checks `adapters/tsconfig.json` before running tests. For desktop development, run `bun install --frozen-lockfile` at the root, in `adapters/` and in `desktop/`. From `desktop/`, run `bun run typecheck` for the renderer and `bun run typecheck:electron` for Electron. CI checks the renderer during the build with `tsc -b`. The ESLint parser and tests that use the older compiler API load TypeScript 6.0.3 from the desktop installation.

Mobile and the site each use their own lockfile and `typecheck` script. Generate the docs manifest before checking the site. Select the language service for each project in your editor. For desktop, use the root native TypeScript 7 language server to match CI.

Use the candidate script, the same Node version, platform and compiler for every run. Put the root and participating subproject dependencies at their project-relative paths in each checkout. Use real directories or hard-link individual files. A directory symlink can resolve paths into another checkout. A v3 baseline records the script digest, effective compiler options, project, installation inputs and dependency resolutions. Regenerate baselines when the checker, compiler or installation inputs change.

Run the Bash commands below from the candidate root. Set `BASE_SHA` to the full baseline commit. Use absolute paths for checkout directories and temporary JSON files. Start with clean baseline checkouts and unused output paths.

- `BASE_DIR` contains the baseline sources with the same frozen dependencies as the candidate. Set `TYPE_BASELINE` to the output path.
- To measure dependency changes too, check out the same commit in `PREVIOUS_DIR`, install from its original lockfiles and set `PREVIOUS_BASELINE` to a separate output path. Use the ordinary comparison when both installations resolve identical dependency inputs.

```bash
(
  set -eu
  candidate="$PWD"
  checker=(bun --no-env-file "$candidate/scripts/pr/wsl-heavy.ts"
    node --max-old-space-size=6144 "$candidate/scripts/pr/type-diagnostics.ts")
  export PR_BASE_REF="$BASE_SHA"
  migration=(--compiler-options-from "$candidate/tsconfig.json")
  previous=()
  if [[ -n "${PREVIOUS_DIR:-}" ]]; then
    cd "$PREVIOUS_DIR"
    "${checker[@]}" --write-previous-install "$PREVIOUS_BASELINE" "${migration[@]}"
    previous=(--previous-install "$PREVIOUS_BASELINE")
  fi
  cd "$BASE_DIR"
  "${checker[@]}" --write-baseline "$TYPE_BASELINE" "${migration[@]}"
  cd "$candidate"
  bun run check:types --baseline "$TYPE_BASELINE" "${previous[@]}"
)
```

Pass `--compiler-options-from` when writing baselines even with the same compiler version. It supports migrating the old root `baseUrl`, strictness default and TypeScript extension option, and enabling `strictNullChecks`. The baseline retains its own file patterns and path mappings. Disabling existing null checks or changing other compiler options stops the comparison. Review changes to root files, transitive sources and dependencies, including any scope warnings. Check the environment if the commit, project, compiler options or installed dependencies differ.

`new` counts new source diagnostics with both revisions using candidate dependencies. With `--previous-install`, the report also counts diagnostics introduced and removed by the dependency change, confirmed survivors and ambiguous matches. New diagnostics and confirmed survivors fail the command. Review duplicates with mixed origins individually. When installation inputs change, nightly reuses candidate dependencies and marks the dependency impact as `unverified` after a successful source comparison. Use the three-way check above to verify it. A result of `0 new` can include historical diagnostics.

### Local Pre-Push Reminder

push no longer runs a local quality gate. `bun run verify` is neither the WSL default nor a prerequisite for committing or pushing. Use these entrypoints only when explicitly choosing extra local PR verification:

| Command | Meaning |
| --- | --- |
| `bun run verify` | Equivalent to `quality:pr` / `quality:verify`: impact-selected PR lanes, with selected coverage blocking locally; no real models, not nightly full sweep or release acceptance |
| `bun run quality:push` | Optional shortcut reusing PR impact/policy/path checks but skipping coverage; not a substitute for complete verification |
| `bun run hooks:install` | Optional local pre-push hook that prints a non-blocking reminder without blocking `git push` |

### PR CI Merge Gate

`pr-quality.yml` selects checks by impact for PRs and every push to `main`. After a push, CI runs in the background and measures coverage for relevant changes against the previous tip. Ordinary label changes skip product tests. Adding or removing an approval label makes the gate check current labels. Adding `run-coverage` requests a separate report for coverage-relevant changes. Label events leave in-progress code checks running.

`pr-quality-gate` checks the technical verdict and current approvals for the same candidate. Each selection must be `true` or `false`. Selected blocking jobs must succeed and unselected jobs must be skipped. The server and desktop shards together run each complete suite. See [Coverage Policy](#coverage-policy) for advisory `coverage-checks`. PR code events and pushes to main replay the base revision of `selection-regressions.test.ts` against the candidate policy to catch simultaneous rule and test regressions. The initial rollout and new branches without a base suite use the candidate examples.

When `scripts/pr/contract-tests.ts` changes and the base revision has a registry, `scope-plan` also checks that the candidate retains the required provider and chat files and named cases registered in the base revision.

Maintainers listed in `Main delivery` can push directly to `main` without PR approval labels. Other contributions require an up-to-date PR, a passing `pr-quality-gate` and one current approval. New commits dismiss stale approvals. Maintainers verify reviews and checks before merging external contributions. `Main history` blocks force pushes and deletion of `main` for everyone. Publication requires separate [release approval](#release-gate).

Individual CODEOWNER authors need no `allow-cli-core-change`; author identity and CODEOWNERS must come from trusted PR/base context. Other contributors' CLI core changes still need the maintainer label; other exceptions remain unchanged. Required PR jobs are offline, need no provider/secrets/paid services, and run on forks. `pull_request_target` may only inspect metadata using trusted base code, never execute PR head, install its dependencies, or expose secrets to it. Editing workflows does not authorize changing branch protection or repository settings.

## Feature Quality Contract

Every feature, bugfix, and behavior change needs verifiable delivery evidence, for humans and AI coding agents alike:

- Include matching tests for executable JS/TS production changes in the same delivery. Each of `desktop/src/`, `src/server/`, the rest of `src/`, and each `adapters/<package>/` is checked separately. Telegram changes require a Telegram regression. Exceptions require maintainer approval and `allow-missing-tests`. Check copy and CSS changes by impact.
- Use unit tests for pure logic, API or request-shape tests for server/API/provider/runtime, and Vitest/Testing Library for desktop UI/store/API. Cross-boundary user flows through UI, WebSocket, provider proxies, native sidecars, or release packaging need E2E/desktop smoke.
- Agent loops, tools, provider routing, model selection, file edits, permissions, recovery, and desktop chat require mock/fixture contracts with the change (see the [deterministic gate](#deterministic-agent-gate-no-model-required)); live evidence cannot replace deterministic regressions.

### Regression Test Design

For defects, use **RED → GREEN → refactor**: reproduce through a real entry point with the smallest regression, confirm failure is from the target defect rather than environment/fixture errors, then make the smallest fix. Refactor only with tests green. If reproduction is unavailable, record inputs, environment, observations, and gaps; an always-passing test is neither a reproduction nor proof of a fix. A same-area file is only the minimum signal; prove behavior too:

- **Drive transitions.** Use `handleServerMessage`, real store actions, or user events, not `setState` assigning a transition's expected result. Direct fixture initialization is still valid.
- **Assert invariants.** Verify which session/model owns the data, not today's screen strings. Inputs and expectations follow the behavior contract; do not change them to hide failures.
- **Cover dropping and keeping.** Test both sides of deduplication, merging, and filtering; reject replays but retain genuine repeated messages. Forward upstream identities such as `uuid` / `toolUseId`, never infer identity from text.
- **Test boundary connections.** Exercise callers and dependencies through real entry points and assert final observable outcomes; do not mock the module under test. Separate green server/store/component tests do not prove messages drive UI.
- **Verify failure and recovery.** Cover errors, timeouts, cancellation, retries/reconnects according to risk, asserting failure state, cleanup, and continued usability without replaying accepted side effects or bypassing permissions.
- **Protect compatibility.** Add evidence for affected legacy key/path/marker behavior; old names do not justify deletion. Migrations need old fixtures for retries after partial failure and for user-cleared preferences not resurrecting from old data on restart after success. These are test requirements, not fix claims.

### Coverage Policy

Exclude generated/build output from product coverage; maintained areas should move toward 75-80%+, and new/changed executable production lines must meet `coverage-thresholds.json` changed-line thresholds. The baseline is `scripts/quality-gate/coverage-baseline.json`; CI compares against the base branch baseline when available and disallows drops beyond the window. Baseline/threshold changes require a maintainer's `allow-coverage-baseline-change` and a reason, never lowering standards merely to pass. Legacy low coverage is debt; new PRs must leave touched areas better than they found them.

In local `bun run verify`, selected coverage is blocking and failures fail verification; add the `run-coverage` label to request an advisory `coverage-checks` report for a PR with coverage-relevant changes. Ordinary PRs skip this job by default. It still measures source coverage, applies the baseline ratchet, reports 75-80%+ target gaps, and checks changed-line coverage. Advisory does not mean failures can be ignored. See [Evidence and Failure Diagnosis](#evidence-and-failure-diagnosis) for collection limits and diagnosis.

#### Coverage References

- [Google Testing Blog](https://testing.googleblog.com/2020/08/code-coverage-best-practices.html): 60% acceptable, 75% commendable, 90% exemplary; 90% is a reasonable changed/per-commit lower threshold.
- [Microsoft Visual Studio / Azure DevOps](https://learn.microsoft.com/en-us/visualstudio/test/using-code-coverage-to-determine-how-much-code-is-being-tested): typically about 80%, with 75% possible for typical requirements and relaxed treatment of generated code.
- [ChromiumOS EC](https://chromium.googlesource.com/chromiumos/platform/ec/+/main/docs/code_coverage.md): at least 80% for new/changed lines.

### Deterministic Agent Gate (no model required)

```bash
bun run check:agent-flow       # real server + real WebSocket + mock CLI
bun run check:agent-e2e        # real server + real CLI agent loop + mock LLM, then recorded-traffic replay
bun run check:agent-replay     # recorded-traffic replay only
bun run check:desktop-ui-smoke # real desktop UI + real permission dialog + mock CLI
```

All four channels run without a provider, credentials, or the public network.

`check:agent-e2e` fakes only the model: a loopback Anthropic-compatible endpoint (`scripts/quality-gate/mock-llm/`) is registered as a provider through the same API as the desktop "add provider" form, and the real CLI runs its real agent loop with real tools on a real (throwaway) disk. The scripted model reacts to plain-language prompts the way a model would, so it shares one scenario catalog with `check:agent-flow:live` (`agent-flow/liveScenarios.ts`): the mock proves the plumbing, the live lane proves a real model lands on the same outcome. Mock-only scenarios assert what only the upstream side can see — the tool's output really went back to the model (nonce check), a denied permission reaches the model as an error result, stopping really closes the upstream connection, and the session recovers after an upstream error. When you change the agent loop, tools, permissions, or provider wiring, add a scenario here rather than only a unit test.

A hand-written mock cannot represent every upstream shape, so `check:agent-e2e` also runs a replay lane (`scripts/quality-gate/replay/`). A maintainer runs each scenario once against real DeepSeek Flash and commits the recorded upstream traffic as `cassettes/*.json`; CI serves it back to the real server and real CLI with no network and no credentials. Recordings preserve thinking/signatures, fragmented and parallel tools, recovery, large output, subagents/Teams, MCP, images, automatic/manual compaction, interrupts, Chinese, and proxied OpenAI Chat streams; the catalog in `scripts/quality-gate/replay/` owns the individual scenarios.

- **Matching**: requests take recorded interactions in order, per queue. Each agent loop (the main agent, a subagent, a teammate) is its own queue, keyed by the first user message that started it, matched strictly on model, stream mode, the last message's role, the user's text, and whether the tool results answer exactly the previous reply's tool calls (parallel tools return in completion order, so only the set is compared). A mismatch returns a 400 `replay_mismatch` and writes a field-level diff to `artifacts/agent-e2e/replay/<format>/<id>.report.json`. Tool-less side calls such as a session title are replayed when recorded and otherwise get a placeholder reply, without failing.
- **Run-specific values**: the throwaway work dir, the sandbox config dir, the project's directory name, session ids, the date, and the temp dir are stored as placeholders such as `{{WORK_ROOT}}` and expanded for each run, also when a path was streamed across several fragments. Values the app mints from the clock that a reply must quote back verbatim (a teammate shutdown request id) are stored as learned slots such as `{{V1}}`: a replay learns this run's value from the first request that carries it and fills it into later replies. Message batching in an agent team depends on timing, so that scenario replays the recorded model latency and stream timing; the others replay at a compressed pace.
- **Drift**: a changed tool list or `max_tokens` that still replays is noted in `drift.md`, not failed. The system prompt and tool schemas carry the OS, shell, and date, which differ between the recording machine and CI, so they are not compared.
- **Re-recording**: when behaviour really changed (a prompt edit sends the model down a different tool path), run `bun run quality:record-cassettes -- --allow-live --only <id>` locally. It reads the key of the DeepSeek provider saved in the desktop app and keeps it in the recording proxy's memory; the sandbox gets a fake key. Each new cassette is replayed once as a self-check, and a recording containing the key, the real home path, or a temp-dir path is rejected. Recording spends real quota and never runs in CI.

`check:agent-flow` covers session creation, runtime selection, first-turn streaming, tool execution, permission allow/deny, tool failure, API error, interrupt, reconnect permission replay, and session recovery. `check:desktop-ui-smoke` clicks the real Allow button in a real browser; it needs `agent-browser` and installed desktop dependencies and skips with a printed reason when either is missing.

For ad hoc UI verification (manual checks, screenshots, or exploratory testing), use a browser tool available in the current session or the repository's isolated desktop preview. Record the steps you performed and what you observed. Use `agent-browser` only in the committed lane (which runs headless on Linux CI) and in the maintainer-run `desktop/scripts/e2e-*-agent-browser.sh` scripts.

Every quality-gate lane that boots the real server runs against a sandbox config dir (`scripts/quality-gate/sandbox.ts`) and fails if it wrote to the developer's real `~/.claude`.

## Evidence and Failure Diagnosis

Bind verification evidence to a candidate: the full Git SHA, dirty diff, and content fingerprints of relevant untracked source, along with the environment (OS/architecture, tool versions and paths), actual commands, exit statuses, final summaries, and logs; also record SHA-256 for release artifacts. Relevant source, dependency, or environment changes invalidate affected prior evidence. Distinguish `passed`, `failed`, `skipped`, `blocked`, and `not run`; an incomplete run, missing final summary, or unknown background-task state is not `passed`. Redact shared evidence: never expose credentials, user configuration, full transcripts, or upstream response bodies.

The main `artifacts/quality-runs/<timestamp>/report.md` / `report.json` embeds scope, result matrices, and coverage summaries, linking to `junit.xml`, `logs/*.log`, and `artifacts/coverage/<timestamp>/coverage-report.md` / `.json`. Compare `execution.lanes` with `results` for filters, actual runs, timing, failures and skip reasons. Evidence from `--only` or `--skip` covers the executed scope.

To reuse a passing offline PR run locally, verify the toolchain and dependencies, plus external inputs including the resolved base commit, on both runs. Supply their respective lowercase SHA-256 digests in `QUALITY_GATE_ENVIRONMENT_SHA256` and `QUALITY_GATE_INPUTS_SHA256`. On the second run set `QUALITY_GATE_REUSE_REPORT` to the original `report.json`. The command regenerates the impact plan and checks the candidate, arguments and execution evidence. Missing or mismatched evidence triggers a fresh run. CI, release and live checks always run.

Replay the original change when reviewing gate performance. Add confirmed missed checks to `selection-regressions.test.ts` and false positives to `change-policy.test.ts` as negative cases. Group distinct run IDs by matching nonempty `reuse.key` to count repeated executions and per-check `durationMs`. Compare `execution.elapsedMs` across runs of the same scope.

The quality runner now captures `candidate.before` / `candidate.after` around lane execution: full HEAD, `indexDiffSha256` for HEAD→index, `worktreeDiffSha256` for index→worktree, and `untrackedSha256` for non-ignored untracked files (sorted by raw filename bytes, including path, permissions, type, and content identity; symlinks record only their target bytes without reading through the link). A read or Git failure marks an endpoint `unknown`, not clean. `candidate.status` is `stable`, `changed`, or `invalid`; `candidate.failures` is separate from lane counts. Changed or unknown candidates fail overall `status` and the CLI exit, with that failure preserved in JSON, Markdown, and JUnit even when all lanes pass.

These fields remain optional in schema version `1` for legacy reports; missing fields do not prove candidate stability. `runtime` records the runner's own name, version, executable, `argv`, platform, and architecture, not inferred child-tool versions. Equal endpoints cannot detect intermediate change-and-restore, and collection is not atomic. There is no automatic cross-run cache or enforced universal preflight; operators still record additional tool versions, package hashes, and platform evidence.

Lane `signalCode` is persisted in logs and reports. An executor exception appends error evidence, preserves existing partial logs, records a failed lane, and continues later lanes; a log's existence alone does not prove completion. Forced termination of the runner itself or artifact-write failure cannot guarantee a final report.

When a check fails, consult the evidence for that failure:

| Failure | Evidence and action |
| --- | --- |
| Failed lane | Summary / Result Matrix in `artifacts/quality-runs/<timestamp>/report.md` and `logs/<lane>.log` |
| Path-aware PR checks | Check same-area tests, CLI core, and coverage policy; maintainer overrides require an explicit decision |
| Coverage gate | `artifacts/coverage/<timestamp>/coverage-report.md` or `.json`; address `changedLines.failures` / `failures`, while `targetGaps` signal technical debt. Missing test-discovery results, a final summary, or expected LCOV is a collection failure, not proof of a product defect or insufficient coverage; investigate logs without changing existing blocking policy |
| Build, types, lint, docs, or native | Fix issues caused by the change identified in the relevant log and rerun affected checks |

Coverage emits phase start/end events as `[coverage]` JSON. The start event identifies the isolated live `capturePath`; after completion, read the persisted `logPath` and `${logPath}.process.json`, since the temporary capture is normally cleaned up. Process JSON records the command, cwd, timestamps, duration, actual `exitCode` (`null` when unknown), `signalCode`, optional `error`, and the runner's own runtime. Spawn/wait exceptions preserve partial output and diagnostics before cleanup and rethrowing the original exception; do not start duplicate checks just because the final summary has not appeared.

Root coverage preserves its existing instrumentation exception: an ordinary nonzero assertion exit can supply coverage only when test-file discovery/completion, the final summary, and single-process LCOV are complete and available, with a note recorded. The original assertion failures still happened; independent `check:server` enforces correctness. Signals, execution errors, and unknown exits cannot use this exception; a signal fails even with exit 0 or `lcovAvailable: true`. Root records `lcovAvailable` independently of suite success; adapters/desktop do not evaluate that field.

Use `changedLines.scope` to interpret changed-line coverage. Check `strategy`, `baseRef`, `diffArgs`, `includes` and `error`.

| Strategy | Actual comparison | Includes | Excludes |
| --- | --- | --- | --- |
| `explicit-base` | `<base>...HEAD` | committed changes | staged, unstaged, untracked |
| `dirty-worktree` | `HEAD` | staged and unstaged changes | committed branch changes, untracked |
| `branch-fallback` | `origin/main...HEAD` | committed changes | staged, unstaged, untracked |
| `none` | no diff selected | nothing | all change types |

A net tracked change against HEAD, staged or unstaged, selects the worktree by default. Untracked files participate in impact analysis. Changed-line coverage uses the scopes above. Collection errors populate `scope.error` and fail the check. Missing line records or zero hits on all changed executable lines in one production file fail the check even when the aggregate passes.

An empty denominator yields `null` for `changedLines.pct`. Desktop Vitest measures only `src/**`. Verify the Electron main process separately. A Bun baseline branch metric of `0/0` means no branch data.

### When the gate is red

- **Changed behavior caused a failure**: fix regressions first; change assertions in the same PR only when intended behavior actually changed, explaining why rather than hiding defects.
- **Unrelated existing failure**: compare the latest PR Quality (push) and full sweep on `main`. A separate fix PR still requires authorization; report a blocker if it cannot be fixed promptly, never bypass required lanes. Quarantine is for maintainer baseline/release tracking only, audited for owners/expiry by `check:quarantine`; it exempts neither normal PRs nor deterministic provider/chat contracts.
- **Intermittent failure**: `check:server` reruns failed files alone; both `FLAKY` (rerun passes) and `FAILED` (fails again) fail the gate. Reruns diagnose races; fix them instead of loosening assertions or extending timeouts. Isolation is a last resort with a recorded reason and owner.
- **Gate change needed**: update `change-policy.ts`, workflows, and their tests together, run `check:policy` and `actionlint` when available, and preserve `pr-quality-gate` and its blocking semantics without changing repository protection unilaterally.

## Maintaining Agent Instructions

Route first-party rules through [root AGENTS.md](https://github.com/LiuGuangHS/EchoFlow-AgentMates/blob/main/AGENTS.md) by area; user-level preferences cannot override repository constraints. Shared guidance must work across models. Revisit duplication and broad stopping conditions as capabilities change without skipping safety/CI contracts. Maintain domain rules, implementation details, and examples in the nearest authoritative source. Use skills for complex procedures: descriptions state applicable tasks and necessary distinctions, multi-workflow skills use short routers, and operational details live in the body/references rather than keyword-heavy triggers.

Module READMEs describe responsibilities/non-goals, entry points, dependencies, data ownership, and development/verification commands, linking designs without copying global rules or storing task logs. Check touched documentation against implementation and fix scoped gaps, not unrelated modules in bulk. Verify source before documenting model defaults, tool formats, or compaction behavior.

Use a bounded feedback loop for reproducible failures/rule conflicts: minimal behavioral regression → shared implementation fix → selected checks → nearest authoritative rule. Documentation-string tests cannot replace behavior evidence. Distinguish requirements, implemented permission/hook/CI enforcement, and pending engineering. Rules requiring exceptionless execution should use appropriate permissions, hooks, or CI; prose is not enforcement, and new automation must respect configuration and authorization boundaries. Stay within the user-requested scope: do not expand permissions, weaken thresholds, retire behavior, change global config, or add endless loops/task ledgers autonomously.

## Live Model Baseline

`quality:baseline` runs real Coding Agent tasks: it starts the local server, creates isolated fixtures, asks a model through chat to fix code, runs tests, and saves transcripts, diffs, verification logs, and a report. It also runs provider live smoke: saved or active OpenAI-compatible providers validate connectivity, proxy conversion, and streaming proxy behavior; env-only provider smoke validates upstream connectivity and the transform pipeline.

Ordinary PRs do not require live checks. Before live smoke/baseline, maintainers must pass deterministic checks; this dedicated procedure also requires an explicit successful `bun run verify` (including selected blocking coverage), a defined provider scope, and quota authorization. Do not turn this into a general commit/push prerequisite. Finding a local provider is not authorization. The default command does not call real models:

```bash
bun run quality:baseline
```

To actually call models, pass `--allow-live` and choose a local provider.

First list your local providers and copyable selectors:

```bash
bun run quality:providers
```

Copy the printed `--provider-model` argument rather than guessing UUIDs/model IDs:

```bash
bun run quality:gate --mode baseline --allow-live --provider-model <provider>:<model-or-role>:<label>
```

To run only provider smoke plus desktop agent-browser smoke, use:

```bash
bun run quality:smoke --provider-model <provider>:<model-or-role>:<label>
```

Repeat `--provider-model` for multiple models. Selectors come from local Desktop Settings > Providers; contributors use their own providers, not maintainer UUIDs or vendor accounts. When names collide, `quality:providers` prints provider IDs. For model IDs containing colons, prefer a role, such as `--provider-model custom:haiku:custom-haiku`, which resolves the actual ID from local configuration.

Without a saved provider, use one-time environment variables for unsaved provider smoke; never put real keys in shell history, logs, or shared reports:

```bash
QUALITY_GATE_PROVIDER_BASE_URL=https://example.com \
QUALITY_GATE_PROVIDER_API_KEY=... \
QUALITY_GATE_PROVIDER_MODEL=model-id \
QUALITY_GATE_PROVIDER_API_FORMAT=openai_chat \
bun run quality:gate --mode baseline --allow-live
```

### When To Run The Baseline

After meeting the dedicated prerequisites above, a trusted maintainer should run the live baseline for changes touching:

- Desktop chat, session resume, WebSocket, or the CLI bridge
- Provider, model, or runtime selection
- Permissions, tool calls, file edits, and task execution
- agent-browser smoke, Computer Use, Skills, or MCP
- Release preparation or broad cross-module refactors

External PRs from forks do not receive repository secrets, and contributors are not expected to pay for model calls. Record `live model: not run (untrusted fork / no provider)` in the PR. A maintainer should add live evidence before merging or releasing high-risk changes; missing live evidence must not make deterministic PR lanes flaky.

## Release Gate

Before a release, run release mode:

```bash
bun run quality:gate --mode release --allow-live --provider-model <selector>:main
```

`quality:release` aliases release mode; real calls still require explicit `--allow-live` and maintainer quota authorization. Release mode composes PR checks, baseline catalog validation, live baseline cases, provider smoke, native checks, and current-platform canonical release `package-smoke --package-kind release`, but does not run every full-sweep check. Reports are written to `artifacts/quality-runs/<timestamp>/`. The publication workflow has the separate deterministic gates below and does not automatically run the manual live release gate.

`release-desktop.yml` verifies the same candidate commit in `verify-governance` (including `check:product-identity` and `check:upstream-content`), `verify-runtime`, and `verify-desktop`. `verify-full-quality` runs the remaining deterministic checks, including coverage and macOS Swift. For a recovered release, coverage compares the candidate to the preceding version on its first-parent history. `publish-release` stages the official desktop draft and issues a checksum receipt only after all four groups pass `release-verify-gate`, along with a successful build and signing preflight.

All six targets upgrade from the previous stable desktop release selected before the build. Version 0.8.0 uses the pinned 0.7.7 installers. Each target reopens a historical session after restart and checks its message. After official staging, download the receipt archive by artifact ID from the workflow summary. Keep `desktop-release-receipt.json`, `evidence/previous.json`, `evidence/comparison.json` and all six `evidence/upgrade-<target>.json` reports together. If a target was rerun, use the reports in that archive rather than choosing among artifacts with the same name. Follow `bun --no-env-file desktop/scripts/verify-desktop-upgrade.ts --help` to add installers and update metadata. Use `--phase smoke` to verify both package digests, candidate commit, run ID and session readback.

Distinguish these evidence layers per target OS/architecture; they are not interchangeable:

| Evidence layer | What it proves |
| --- | --- |
| Source / build | Tests, type checks, and builds for an identified candidate; not that a distributed package runs |
| Package structure | Metadata, resources, sidecars, and update files in an identified artifact; static or cross-platform inspection does not prove native launch |
| Native packaged runtime | The actual distributed package running on matching OS/architecture, exercising the app, sidecars, and key user paths; mocks or local Electron development smoke are not substitutes |
| Install / upgrade / data preservation | Actual installation and upgrades from supported older versions, preserving user data, custom directories, and settings |
| Signing / notarization / launch policy | Signing, notarization, and Gatekeeper as applicable to the platform and explicitly selected release mode; unsigned macOS / Windows packages are allowed with disclosed limitations, not counted as passing signing acceptance |

For each layer, follow the [common evidence requirements](#evidence-and-failure-diagnosis), recording candidate, target, and artifact SHA-256 and linking evidence to the same artifact actually published. Rebuilding or signing changes bytes: relink and revalidate affected evidence. All platforms in the platform matrix below remain supported; one platform's results cannot stand in for other targets or silently remove them. `skipped`, `UNEXERCISED`, and `blocked` / `not run` do not prove those paths covered; valid unrelated skips remain allowed, without changing lane statuses or existing blocking rules.

Before publication, use the same artifact intended for release for applicable native launch, installation, older-version upgrade/data preservation, and signing/notarization checks; do not require an unpublished candidate to exist on the official update feed. Verify the post-publication real update path from an older client through hosted metadata, download, installation, and restart separately (below); do not backdate that evidence as a passed pre-publication check.

The workflow pauses before official publication. Maintainers review native runtime, installation, and upgrade evidence for each target before approving promotion. In release mode, live lanes are not allowed to be silently skipped. Missing providers, model quota, or external account access will fail the gate and must be recorded as a release blocker.

## Releases and Auto-Update

`desktop/package.json` is the single source of the desktop version number. A real release requires the version, the Git tag, and `release-notes/vX.Y.Z.md` to match exactly. Mobile has an independent version line: `mobile/package.json` and `mobile/app.json` must agree with each other, not with desktop.

In-app updates are driven by `electron-updater`, with artifacts hosted on GitHub Releases:

| Platform | Install / update target | Metadata |
|---|---|---|
| macOS arm64 / x64 | `dmg` for installation; signed `zip` for Squirrel.Mac updates, manual updates in unsigned mode | `latest-mac.yml` published only in signed mode |
| Windows x64 / ARM64 | NSIS `.exe` | `latest.yml` |
| Linux x64 | `.AppImage` for updates, `.deb` and `.rpm` for manual install | `latest-linux.yml` |
| Linux arm64 | `.AppImage` for updates, `.deb` and `.rpm` for manual install | `latest-linux-arm64.yml` |

The release workflow generates `latest*.yml` inside each platform matrix job, renames colliding metadata to `latest-<platform>.yml`, and finally lets `scripts/release-update-metadata.ts` merge them back into the standard filenames electron-updater expects. Do not change this so each matrix job publishes the GitHub Release directly — the metadata files would overwrite each other.

### Artifact names

File names follow `build.artifactName` in `desktop/package.json` and the release workflow's per-platform asset lists, with the prefix `EchoFlow-AgentMates-<version>`. macOS uses `-mac-arm64` / `-mac-x64` with `.dmg` or auto-update `.zip`; Windows uses `-win-x64.exe` / `-win-arm64.exe`. Linux x64 uses `-linux-x86_64.AppImage`, `-linux-amd64.deb`, and `-linux-x86_64.rpm`; Linux ARM64 uses `-linux-arm64.AppImage`, `-linux-arm64.deb`, and `-linux-aarch64.rpm`. Do not assume electron-builder spells `${arch}` identically across Linux formats.

Renames have three hard constraints, each checked by `scripts/pr/release-workflow.test.ts` against electron-updater's selection logic:

- `latest.yml`, `latest-mac.yml`, `latest-linux.yml` and `latest-linux-arm64.yml` are hard-coded by installed clients and cannot change.
- The Apple Silicon zip name must contain `arm64` and the Intel one must not; otherwise Apple Silicon machines get "updated" to the Intel build.
- Both Windows installers share one `latest.yml`, and the updater picks by the `x64` / `arm64` in the name; without them, ARM devices install the x64 build.

`.blockmap` files are published alongside macOS and Windows release artifacts and are also checked by package-smoke on the runner. Differential downloading is disabled by default; it is used only when explicitly enabled and the download feed passes the differential contract, otherwise downloads are full. See `desktop/electron/services/updater.ts` for the decision. After Windows installer signing, `scripts/refresh-windows-update-metadata.ts` rebuilds the blockmap and verifies it matches the final installer; publication checks blockmap and `latest*.yml` version consistency for each architecture. Releases do not attach `install-macos-unsigned.sh` or scripts that remove quarantine attributes or disable system protections. Unsigned macOS builds still generate update files for package-structure checks, but do not publish macOS channel metadata to the public update feed; retained ZIP / blockmap files do not establish auto-update availability.

### Signing secrets

The `macos_signing` input explicitly selects `unsigned` or `signed`, defaulting to `unsigned`. Release Please uses the `MACOS_SIGNING_MODE` repository variable, falling back to `unsigned` when unset. Missing credentials never cause a silent fallback. Unsigned builds have no Developer ID signature or Apple notarization, and the OS may warn or block installation or launch. Native-component signature checks remain unchanged, so Computer Use is unavailable and updates require manual download and installation. Release notes must disclose these limitations.

Signed mode retains all signing, notarization, and launch-policy gates and fails on missing configuration. macOS signing and notarization depend on these GitHub Actions repository secrets:

```text
MACOS_CERTIFICATE
MACOS_CERTIFICATE_PASSWORD
APPLE_ID
APPLE_APP_SPECIFIC_PASSWORD
APPLE_TEAM_ID
```

`MACOS_CERTIFICATE` is the base64 content of a Developer ID Application `.p12`. The project does not ship a `.pkg`, so no Developer ID Installer certificate is needed.

Windows signing goes through SignPath and is off until approval lands: tag pushes, manual releases and manual drafts all produce unsigned Windows installers. Auto-update still works; users may just see a SmartScreen prompt. The switch is the `WINDOWS_SIGNING_ENABLED` repository variable:

- Unset or anything but `true`: Windows is not signed, and the preflight only emits a notice.
- `true`: the `SIGNPATH_*` variables and `SIGNPATH_API_TOKEN` are required, and a non-draft release with missing configuration is refused.
- A manual `Release Desktop` run can override it with the `windows_signing` input: `auto` follows the variable, `unsigned` skips signing for that run, and `signed` forces it (failing if configuration is incomplete), so a draft can be trial-signed before the variable is turned on.

Before turning signing on, update the installer artifact configuration in SignPath to match `.github/signpath/windows-installer.xml` (`EchoFlow-AgentMates-*-win-*.exe`), then trial-sign a draft. As long as unsigned Windows releases remain possible, never add `publisherName` or `verifyUpdateCodeSignature` to `desktop/package.json`: clients built with either would reject every later unsigned update, with no way to recover in place.

The application artifact configuration must also match `.github/signpath/windows-application.xml`: it includes the source-built `agent-desktop.exe` alongside the main application and sidecar. When signing is enabled, the workflow submits, restores, and verifies all three executables before building the installer. After adding the native runtime, synchronize the SignPath configuration and trial-sign a draft first; signing the installer does not sign its embedded runtime executables.

### Pre-release checks

Compare the candidate with the previous desktop release. Describe the tasks people can now complete, upgrade steps, and platform limits in `release-notes/vX.Y.Z.md`. Start with `# EchoFlow AgentMates vX.Y.Z`, then a Chinese summary and an English summary. Give each summary one line of plain text, with blank lines between paragraphs. Start the details with a level-two heading. Use the version from `desktop/package.json` and verify Android and iOS delivery separately.

In the version PR, run `bun run sync:release` and include the updated blocks in all three READMEs. The `scripts/release.ts` helper includes these changes automatically. The site build reads both summaries from the same file and the download page uses them only for matching installers. Run `bun run check:release-surface` and review the bilingual feature descriptions, actions, and screenshots. PR and release checks verify that the summaries match.

```bash
bun run scripts/release.ts <version> --dry
bun test scripts/pr/release-workflow.test.ts scripts/release-update-metadata.test.ts scripts/quality-gate/package-smoke/index.test.ts
bun run check:policy
```

Before running `bun run scripts/release.ts <version>` for real, confirm `release-notes/v<version>.md` exists and check whether existing authorization covers the branch-creation and commit side effects; ask only if those actions are not already covered. A non-dry run creates `release/vX.Y.Z` and commits the version files and release notes; it does not create a tag, push, or publish. By default it updates only desktop; explicitly pass `--mobile <patch|minor|major|x.y.z>` to also increment the independent mobile version.

### Release steps

Maintainers listed in `Main delivery` can fast-forward `main` directly. Other contributions require a reviewed PR and a passing `pr-quality-gate`. Landing on `main` does not authorize publication. Start official staging only from the trusted `Release Please` workflow. It validates the tag and commit, then calls `Release Desktop` with `official_release: true` to stage the draft. Do not treat a direct tag push as the official release process.

1. Choose the version and prepare `release-notes/vX.Y.Z.md`. If using a version branch, create it with `bun run scripts/release.ts X.Y.Z`. Set `desktop` in `.release-please-manifest.json` to the same version and follow the delivery rules for `main`.
2. Confirm the candidate and run `Release Please` manually from `main` in Actions. Enter `release_tag` (such as `vX.Y.Z`) and the full commit `release_sha`, select `prepare_draft` and leave `staged_artifact_id` blank. The workflow validates the version, commit and notes, creates the tag and draft if needed, then calls `Release Desktop` to check, build, sign and upload assets. The summary links to the checksum receipt and its artifact ID. The receipt lists the release ID, tag, candidate SHA and each asset’s name and SHA-256 digest.
3. Download the draft assets, compare their SHA-256 digests with the receipt, and record the [pre-publication evidence](#release-gate) for each target. Once the evidence is complete and publication is authorized, dispatch `Release Please` from `main` with the receipt’s `release_tag`, `release_sha`, and `staged_artifact_id`. Leave `prepare_draft` off. Promotion checks the staging run provenance, the commit behind the tag, the draft ID, and the complete remote asset set, then publishes those bytes without rebuilding. Site sync starts after publication. In the default mode, separate mobile delivery runs only when `MOBILE_RELEASE_ENABLED=true`.
4. If all official draft assets were uploaded but the receipt upload failed, rerun the failed staging job in the same run. It can reissue the receipt without modifying the draft only after verifying the tag, draft identity, metadata, six reports, and every asset name, state and digest. Preserve partial uploads or mismatches for review and obtain authorization before changing the draft. For an expired receipt or a rebuild, prepare an empty draft with authorization, then dispatch `Release Please` from `main` with the original `release_tag` and `release_sha` and leave `staged_artifact_id` blank. Recheck the evidence against the new receipt. `bun run scripts/release.ts --tag <version>` creates a local tag only and does not publish an official release. Published releases cannot be overwritten. Standalone `Release Desktop` drafts do not produce an official receipt.

**Optional: stage the paired Android app with desktop.** The `joint_android` option is off by default. It needs separate authorization for production credentials and EAS build quota. Use it only for changed mobile inputs with a version increase and a complete paired-app record on the previous stable release. The initial candidate must match the dispatched `main` workflow commit and the draft must be empty. Do not combine this with a same-version repair. Tag creation can precede verification; never move a tag after failure. Android and desktop builds run in parallel after all four checks and signing preflight pass. Stop if the free plan cannot be verified. Reconcile pending or uncertain builds first. Reruns can only reuse a matching successful build.

Select `joint_android` on both staging and approval. The sole draft writer verifies the paired APK and `mobile-release-android.json`. Keep the original 21/22-item desktop receipt. Also check `mobile-release-receipt.json`, `evidence/mobile-release-android.json`, and the 23/24-item `joint-release-receipt.json`. Verify the candidate and workflow commits, release ID, run and attempt, and Android artifact ID and digest. Approve the full receipt archive ID, not the Android artifact ID. Confirm package and signer continuity, an increased version code and pairing retention on an actual device upgrade. If only the receipt is missing, retry the failed staging job in the original run. Stop and preserve the evidence if the previous stable release changes, uploads are partial or digests differ.

If the publish request loses its response, retry promotion with the same receipt and mode. The workflow verifies the public release identity, notes, and assets before continuing delivery. Joint delivery skips the separate `Release Mobile` workflow and does not deliver iOS. If desktop publication succeeded and delivery failed, retry the failed delivery jobs or run `Deploy React Site` (original tag) and, in default mode, `Release Mobile` (original tag and target platform) separately. Check the existing APK and delivery record before retrying mobile delivery. Select `free_only` to stop delivery if eligibility for a free build cannot be confirmed.

The v0.8.0 Windows profile upgrade repair has separate authorization. Run `Release Please` twice from the same `main` commit with the original tag and tag SHA, `windows_repair` enabled and `prepare_draft` disabled. Leave the receipt ID empty on the first run. Check native upgrades, installers, blockmaps and update metadata for both architectures, then supply the same `staged_artifact_id` on the second run. Original assets retain their IDs with an `.original` suffix. The workflow switches `latest.yml` last. Retry interrupted promotion with the same receipt.

For the v0.8.0 workspace startup repair, follow the same two-run procedure and select only `desktop_repair`. Verify full coverage for the pinned candidate, confirm the workspace opens after upgrading from 0.7.7 on all six targets, and check the 21 desktop files in the receipt. Originals keep their IDs with a `.before-workspace` suffix. Promotion verifies all 28 existing assets before switching the installers and then the three update channels. Users already running 0.8.0 need to install the same-version repair manually.

### Verify one real update path

This is post-publication update-path acceptance, not a pre-publication gate that requires publishing the candidate first. Package and installation/upgrade checks still run before publication as described above. Every release should be verified by upgrading from the previous stable build at least once:

1. Install the previous stable release from GitHub Releases.
2. Publish the candidate through the Release Please process above and confirm its authorized `Release Desktop` workflow finishes green; do not substitute a direct tag push for official publication authorization.
3. Open the old build and wait for the startup check, or check for updates manually in settings.
4. Confirm the new version is offered, then install and restart.
5. After restart, confirm the version in About, and that providers, sessions, skills, agents, memories, custom pets, and a custom data directory all still work.
6. Confirm historical attachment context, subagent details, and task state restore correctly; open a pet window and check the overlay and current-session navigation.

Platforms differ in what matters: in macOS signed mode, confirm the release job used signed artifacts and the launch-policy check passed; in unsigned mode, verify manual installation/upgrades and data preservation instead of auto-update, recording OS warnings and Computer Use unavailability; on Windows confirm `latest.yml` and both `-win-x64.exe` / `-win-arm64.exe` installers are in the release assets, and remember that a SmartScreen prompt on an unsigned build does not mean the updater failed; on Linux verify auto-update through the AppImage, since `.deb` and `.rpm` ship as manual installers only.

## FAQ

### Can I run checks without a provider?

Yes: run the [impact-selected](#path-aware-pr-checks) deterministic commands; `verify` also needs no real model. Only explicitly authorized live checks need a provider; see [Live Model Baseline](#live-model-baseline).

### What if provider selectors conflict?

Copy `quality:providers` output rather than guessing selectors; see [Baseline arguments](#live-model-baseline) for collision fallback and role selection.

### What if a model ID contains a colon?

Use the role-selector example in [Baseline](#live-model-baseline).
