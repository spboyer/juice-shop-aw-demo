# Agentic Workflow Factory canvas

A read-only operations view of the agentic modernization factory. It answers,
at a glance, where work is, what is running in parallel, what stopped and why,
and what the agents spent. It reads everything live from GitHub: issues, pull
requests, Actions runs and jobs, and gh-aw run data. It writes nothing except
the confirmed **Reset demo…** action.

It runs in two places from the same code:

- **Copilot app canvas** `aw-factory` (`extension.mjs`), with an optional
  `repo` input (`owner/repo`, default `spboyer/nuget-gallery-aw-demo`).
- **Standalone preview** (`preview.mjs`) in any browser, for screenshots and
  customer demos.

## What it shows

| Area | Contents | Source |
|---|---|---|
| Header | Repository, current cycle, collection time, overall status, and whether `.github/aw-factory.json` or the defaults are in use (linking to [`aw-demo/ADOPT.md`](../../../aw-demo/ADOPT.md)). The overall status is one of *Working*, *Awaiting CI*, *Awaiting review*, *Blocked*, *Delivered* (at least one PR merged and nothing open), *Idle*, *Resetting* or *Data unavailable*. Golden signals: lead time (median, issue created to PR opened), throughput (PRs this cycle), errors (open incidents, with failed runs that a later run fixed counted as *resolved* and linked), queue depth, workers busy of the WIP limit, and AI credits this cycle with tokens, AIC per opened PR and, once a PR merges, AIC per merged PR | All of the below |
| Executive summary | The first section under the title rows, for a viewer who is not an engineer. One sentence for the current cycle, for example *Cycle c23: 3 issues became 4 PRs in 8 min. 4 waiting for review.* The time runs from the first issue filed to the last PR opened, over the issues that have PRs. Four figures follow: **Delivered** (merged PRs of opened PRs), **In progress** (workers running and PRs in CI), **Needs you** (the blocking *Needs attention* items plus PRs waiting for review, each opening its drawer; advisory notes don't count) and **Cost** (AIC this cycle and, once a PR merges, AIC per merged PR). When gh-aw has measured nothing, Cost reads *Not measured* with the reason, never 0. The summary scrolls away; the title rows, golden signals, policy and notice stay pinned | The shaped state below |
| Policy and limits | How the work is done, without clicking: intake and worker engine, model routing and models seen, timeout, issues/PRs per run, WIP limit, line budget, parts per stack, the paths workers may edit, threat detection, retries, and the gh-aw AIC caps (`max-ai-credits`, `max-daily-ai-credits`) with the spend bound they imply per intake run. A setting that isn't in the workflow frontmatter says so | Intake and worker workflow `.md` sources, `.github/aw-factory.json`, gh-aw run data |
| Now / next / needs attention | One line on what is running, what happens next, and what needs a person (blocked issues, unresolved failed runs, failing CI, PRs over budget, CI awaiting approval, a failed Stack CI trigger, an interrupted reset). A failure that a later run fixed is listed as resolved, not as needing attention. Every phrase opens its drawer | The shaped state below |
| Station flow | Assessment, Intake, Queue, Worker (agent, threat detection, safe outputs), PR, CI, Review. Each shows work in progress, active and waiting time, and an andon with the GitHub annotation text when a run stops | Actions runs, jobs and check-run annotations; labels; PR checks |
| Parallel workers | One lane per worker run on a shared time axis: waiting for a runner, then each job, with exact start and end times, the model, the run's AIC and its share of the per-run AIC cap. Overlapping lanes are the parallelism; the header shows the peak. The axis defaults to the **latest wave** (runs one intake run dispatched, or that started within two minutes of each other), padded by a minute, so a parallel burst stays readable; **Whole cycle** shows every worker run from the cycle's start. A finished lane says what the run did: *Opened PR #31*, *No safe outputs; PR #31 was already open* (an idempotent rerun), or *No PR; relabeled and commented on #34* | Actions jobs API, gh-aw safe outputs and lineage |
| Pull requests and stacks | `main` then part 1, part 2… for each issue, with the merge order, changed lines against the line budget, and CI and size-check status on every PR. Over-budget PRs get an advisory andon on the card; the size check never blocks merging. A stack also shows its `AW Demo: Stack CI trigger` run as one line of CI plumbing (it pushes an empty commit so parts after the first get CI); it is never a worker lane | `gh pr list` status checks, Actions runs |
| Work items and provenance | finding, intake run, issue, worker runs, PRs, CI for every item, with how each link was matched | Markers, gh-aw safe outputs, run names, branches |
| Modernization assessment | Status of the `AW Demo: Assessment` run, projects, packages, APIs analyzed, findings by severity, findings table and report links. Each finding links to its issue | Assessment artifact, or the committed report (labeled) |
| Tokens and AI credits | Current-cycle totals and a roll-up by stage, model and item | `gh aw logs --json` |
| Earlier cycles | Runs, PRs, AI credits and tokens per earlier cycle, kept separate | Same as above |
| Details drawer | Click any station, lane, PR, item or finding. Runs show the step timeline, model, reasoning effort, routing, input/output/cache tokens, AI credits, threat-detection job, verdict and model, safe outputs applied, tool calls, network firewall counts and links. Items show their totals (AIC and tokens from their worker runs, wall clock) and an evidence trail with one linked row per hop: each finding, the intake run, the issue, each worker run (with its share of the AIC cap), each PR part and each Stack CI trigger run | Actions jobs API, `gh aw logs`, `gh aw audit` |

Deep links: append `#run:<id>`, `#item:<n>`, `#pr:<n>`, `#station:<id>` or
`#finding:<key>` to the URL.

### Rules the view follows

- **Measured only.** Models, tokens and AI credits come only from gh-aw
  (`gh aw logs --json`, `gh aw audit --json`). Nothing is estimated. Runs
  still in progress or not yet collected show as pending. A run that stopped
  before the agent started shows **no tokens**, never zero.
- **Every panel states its data.** Each panel header shows *Live*,
  *No data yet*, *Partial* (with the reason) or *Unavailable*, and when the
  data was collected. A failed `gh` call never renders as an empty board.
- **Text, not color alone.** Every status is a text badge; color only
  reinforces it. Light and dark themes follow the host, or `?theme=dark` /
  `?theme=light`.
- **Public-repo safe.** The canvas shows counts, names and links. It drops
  prompts, agent output and file paths from gh-aw data.
- **Cycles.** An applied (non-dry-run) reset starts cycle `c<run number>`.
  The board shows the current cycle; earlier cycles keep their totals under
  *Earlier cycles*. A reset that is cancelled or fails shows under *Needs
  attention*, because it may have archived only part of the cycle.
- **CI comes from PR checks.** CI runs don't count as factory errors on their
  own. A check waiting for workflow approval reads *awaiting approval*, not
  failed. The `PR size` check is advisory.
- **Reset is gated by a dry run.** **Reset demo…** first dispatches
  `AW Demo: Reset` with `dry_run=true`, shows that run's plan (runs to
  cancel, PRs to close, branches to delete, issues to close or delete, items
  to archive, failure-report actions, assessment output to remove, restart
  choice) with a link to it, and enables **Reset demo** only for a successful
  dry run from the last 30 minutes. The server enforces the same gate. After
  confirmation the dialog and the header show the reset run's link and live
  status (`GET /api/reset/status/<run id>`), and the board reloads into the new
  cycle when the run completes.
- **Plain Actions runs have no usage.** The assessment workflow publishes the
  committed GitHub Copilot modernization output without calling a model in CI,
  and the Stack CI trigger only pushes a commit, so neither shows tokens or
  AIC. Usage is collected only for gh-aw (`.lock.yml`) workflows. The
  Assessment station and run drawer say *Published upgrade-agent report
  (analyzed &lt;time&gt;)*, using the report's `analysisStartTime`, so a
  seconds-long publish run never reads as the analysis.
- **Recommendation versus delivery.** Each finding row in the evidence trail
  shows the tool's recommendation (from the report's structured properties,
  then its *replace with new package* line). Each PR row shows what the PR's
  project and props diff delivered. When they differ, the row says so, for
  example *tool xunit 2.9.3 → delivered xunit.v3 3.0.1*, with the reason only
  when nuget.org's deprecation metadata for the recommended version names the
  delivered package as its alternate. Otherwise it says no reason is recorded.

## Data contract

The canvas parses machine-readable fields, never prose. See
[`aw-demo/CONTRACT.md`](../../../aw-demo/CONTRACT.md). In short:

- Labels `aw-demo`, `aw:queued`, `aw:pr-opened`, `aw:blocked`, `aw-cycle:<cycle>`.
- A hidden marker in factory issue and PR bodies:
  `<!-- aw-factory {"v":1,"cycle":"c12","finding":"<rule>@<project dir>","issue":42,"stack":{"root":"main","position":1,"of":2,"base":"main"}} -->`
  Issue markers also list `findings` (every part's key, in part order) and
  have `"stack":null`.
- Worker runs are named `AW Worker #<issue>`; PR branches are
  `modernize/<cycle>-i<issue>-p<part>`. A PR's part number comes from the
  branch's `-p<part>` suffix, then the marker, then its base branch.
- A PR is factory work only when it was opened by the workflow token
  (`github-actions`) or carries the `aw-demo` label, and its branch is under
  the configured prefix (`modernize/`). A branch name or marker alone is not
  enough, so a maintainer PR that documents the marker never gets a card or
  counts in a KPI. Factory PRs from before the contract, on other branches under
  the prefix, render as *Legacy, no marker* and join their issue by closing
  reference.
- `AW Demo: Stack CI trigger` runs are named
  `AW Stack CI trigger (AW Worker #<issue>)`, or `(#<issue>)` when dispatched
  by hand; the canvas ties them to the issue's stack.

Post-jobs stamp markers when the run that created an item finishes, so an
item can briefly exist without one. Items without a valid marker still render,
joined by the `Finding: <key>` lines in the issue body, labels, the branch and
gh-aw safe-output targets, and say why:

| Tag | Meaning |
|---|---|
| *Marker pending* | Has a cycle label; the run that stamps it is still running |
| *No marker stamped* | Has a cycle label, but its run finished without stamping one (for example, it predates stamping) |
| *Legacy, no marker* | No cycle label: created before markers existed |
| *Invalid marker* | The marker is not valid v1 JSON, with the reason |

How links are matched, in order:

| Link | Matched by |
|---|---|
| Worker run to issue | `#N` in the run name, then the branch, then gh-aw safe-output targets |
| PR to issue | Marker `issue`, then the branch, then the PR's closing reference |
| Issue to intake run | gh-aw `create_issue` safe output, then creation time within the run |
| Issue to finding | Marker `finding`, then the `Finding:` line |
| Worker run to intake run | gh-aw orchestration lineage (`episodes[]`, `edges[]`) |

## Use it on another repository

1. Open the canvas with `repo` set to `owner/repo`, or run
   `node preview.mjs --repo owner/repo`.
2. If the repository uses different names or limits, add
   `.github/aw-factory.json` on its default branch (see
   [`aw-demo/ADOPT.md`](../../../aw-demo/ADOPT.md) for the full adoption
   checklist). Top-level keys are shared with the factory workflows (the
   worker and the `PR size` check read `lineBudget` and `maxParts` there, and
   `scope.allowedFiles` lists the paths workers may edit); keys under `canvas`
   override them for the canvas only. The canvas also accepts the names used
   in this repository's file: `labels.item` (for `demo`),
   `labels.cyclePrefix`, `workflows.prSize` (for `sizeCheck`), a single
   `workflows.ci` string and `assessment.fallbackDir` (for `committedPath`).
   Every key is optional:

   ```json
   {
     "lineBudget": 400,
     "maxParts": 4,
     "wipLimit": 3,
     "scope": { "allowedFiles": ["src/MyLib/**", "tests/MyLib.Tests/**"] },
     "canvas": {
       "branchPrefix": "modernize/",
       "resetWorkflowFile": "aw-reset.yml",
       "labels": { "demo": "aw-demo", "queued": "aw:queued", "prOpened": "aw:pr-opened", "blocked": "aw:blocked", "cyclePrefix": "aw-cycle:" },
       "workflows": {
         "assessment": "AW Demo: Assessment",
         "intake": "AW Demo: Intake",
         "worker": "AW Demo: Worker",
         "reset": "AW Demo: Reset",
         "stackCi": "AW Demo: Stack CI trigger",
         "ci": ["Status library CI"],
         "sizeCheck": "PR size"
       },
       "assessment": {
         "artifact": "modernization-assessment",
         "committedPath": "aw-demo/assessment/copilot-modernization/net10.0",
         "tool": "GitHub Copilot modernization",
         "plugin": "upgrade-agent",
         "toolVersion": null,
         "readmePath": "aw-demo/assessment/README.md"
       },
       "adoptionUrl": "https://github.com/<owner>/<repo>/blob/main/docs/adopt.md"
     }
   }
   ```

   `toolVersion` is shown next to the assessment tool's name; when it is
   `null`, the canvas reads the version from `readmePath`. `adoptionUrl` is
   where the header's config indicator links.

The assessment comes from the configured artifact (`modernization-assessment`)
of the latest successful assessment run, with report links to the committed
copy it publishes. Without one, the canvas reads `assessment.json` under
`committedPath` and labels the source as the committed report.

## Standalone preview

Requires Node 20 or later and an authenticated `gh` CLI with the gh-aw
extension (`gh extension install github/gh-aw`).

```powershell
# Live data, loopback only
node .github/extensions/aw-factory/preview.mjs
node .github/extensions/aw-factory/preview.mjs --repo owner/repo --port 4317

# Labeled synthetic test fixture: three parallel workers, a two-part stack,
# a blocked item and a legacy item. For layout review only; reset is disabled
# and the page shows a permanent "Fixture data" banner.
node .github/extensions/aw-factory/preview.mjs --fixture .github/extensions/aw-factory/tests/fixtures/parallel-stack.mjs --port 4318
```

Then open `http://127.0.0.1:4317/`. The server binds to `127.0.0.1` only and
rejects other `Host` headers. The reset endpoint needs a per-process token
that only the served page holds, plus an explicit confirmation.

## Collection and caching

`data.mjs` runs `gh` and caches results so refreshing respects rate limits:

- Issue, PR and run lists share one 15-second window per repository.
- Jobs for active runs refresh every 10 seconds; finished runs' jobs and
  annotations are kept.
- `gh aw logs` runs in the background for agentic runs that finished and are
  not yet measured, at most twice per run. `gh aw audit` (about 20 seconds)
  runs once per run, when its drawer opens or to warm the latest runs.
- At most four `gh` processes run at once. Results persist in
  `%TEMP%/aw-factory-cache/<owner>__<repo>/` (or the OS temp directory), so a
  restart doesn't recollect finished runs.

The page refreshes every 15 seconds while work is active and every 45 seconds
when idle, and only re-renders what changed.

## Files

| File | Role |
|---|---|
| `extension.json`, `extension.mjs` | Copilot app canvas registration and the `refresh` action |
| `server.mjs` | Loopback HTTP server shared by the canvas and the preview |
| `preview.mjs` | Standalone preview command |
| `data.mjs` | `gh` and gh-aw collection, caching, reset dispatch |
| `model.mjs` | Pure functions that turn raw data into the view state |
| `page.html` | The UI |
| `tests/` | `node:test` unit tests and the labeled fixture |

## Tests

```powershell
node --test ".github/extensions/aw-factory/tests/*.test.mjs"
```

The tests cover marker parsing and marker states, finding keys and lines,
cycles, stacks (part order, merge order), check classification (approval,
advisory size), worker and intake outcomes, resolved versus open failures, the
overall status, dispatch waves, AIC caps, the Stack CI trigger, configuration
aliases, usage states and the token roll-up, AIC per opened and merged PR,
the executive summary (headline counts, *Needs you* with and without
failures, unmeasured AIC), panel data states, policy from workflow
frontmatter, the dry-run reset plan, gh-aw record slimming and lineage, and
the full view state built from the fixture.
