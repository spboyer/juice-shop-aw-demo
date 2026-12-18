# Security factory data contract

Scripts and the AW Factory canvas read factory state only from the fields
below. They never parse prose. Version 1, adapted from the NuGet factory
contract with two additions: `route` and `alerts`.

## Cycle

- Each **Security Factory: Intake** run is one cycle, named
  `c<run number>`. Intake creates the label `aw-cycle:<cycle>` before it
  opens issues.
- Every factory issue and PR carries `aw-cycle:<cycle>`. The marker's `cycle`
  field wins when the two disagree.
- There's no reset. Earlier cycles' items stay as they are, and intake skips
  any alert that already has a factory issue, open or closed.

## Labels

| Label | Meaning |
|---|---|
| `aw-demo` | Factory item |
| `aw-cycle:<cycle>` | Cycle the item belongs to |
| `aw:queued` | Issue waiting for, or being worked by, its fixer |
| `aw:pr-opened` | The issue has a PR |
| `aw:blocked` | Stopped. An issue comment says why. |
| `aw-route:autofix` | Fixed by Copilot Autofix |
| `aw-route:copilot` | Fixed by the Copilot cloud agent |

PRs carry `aw-demo`, `aw-cycle:<cycle>`, and their `aw-route:*` label.

## Key lines

Every factory issue body has these lines, each on its own line. gh-aw adds a
footer after them, so read them anywhere in the body:

```
Finding: <finding key>
Route: autofix | copilot
Alerts: <alert numbers, comma separated>
```

| Finding key | Source | Route | Alerts |
|---|---|---|---|
| `cs:<alert number>` | One code scanning alert | `autofix` | That alert |
| `dep:<ecosystem>/<package>@<manifest path>` | Every open Dependabot alert for one package in one root manifest | `copilot` | Every alert in the group |

The gh-aw sanitizer rewrites `x@y` to `x(at)y` in agent output. Readers
replace `(at)` with `@` on these three lines before parsing.

When a fix opens a PR, the issue also gets a `PR: #<number>` line. It is
the link from issue to PR for both routes.

## Marker

Every factory issue body ends with one hidden marker:

```
<!-- aw-factory {"v":1,"cycle":"c3","finding":"cs:78","issue":12,"route":"autofix","alerts":[78],"stack":null,"pr":40} -->
```

| Field | Issue body | Autofix PR body |
|---|---|---|
| `v` | `1` | `1` |
| `cycle` | Cycle id | Cycle id |
| `finding` | Finding key | Finding key |
| `issue` | The issue's own number | The issue the PR fixes |
| `route` | `autofix` or `copilot` | `autofix` |
| `alerts` | Alert numbers | Alert number |
| `stack` | `null` | `{"root":"main","position":1,"of":1,"base":"main"}` |
| `pr` | PR number, once a PR exists | absent |

The intake post-job `stamp_markers` writes the issue marker, because gh-aw
strips HTML comments that the agent writes. **Security Factory: Fix**
rewrites it with `pr` when it links the PR. Between issue creation and the end
of the intake run, an issue has no marker; fall back to the labels and key
lines.

Copilot PRs have no marker, because Copilot rewrites its own PR description.
Link them through the issue's `PR:` line, the issue marker's `pr`, or the PR
labels.

## Workflows and runs

| Workflow name | File | Run name | Inputs |
|---|---|---|---|
| `Security Factory: Intake` | `sec-intake.lock.yml` (from `sec-intake.md`) | `Security Intake (<cycle>)` | none |
| `Security Factory: Fix` | `sec-fix.yml` | `Security Fix #<issue>` | `issue_number`, `cycle` (optional) |
| `Security Factory: Sync` | `sec-sync.yml` | `Security Sync (PR #<n> <action>)` or `Security Sync (manual)` | none |
| `Juice Shop CI` (job `Build and lint server`) | `ci.yml` | default | none |
| `PR size` (job `PR size`) | `pr-size.yml` | default | none |

Intake starts one Fix run per new issue. Fix runs for different issues
overlap; runs for the same issue queue. A rerun for an issue that already has
a PR does nothing.

## Branches

- Autofix PRs: `secfix/<cycle>-i<issue>-cs<alert>`.
- Copilot PRs: `copilot/…`, named by Copilot. The PR's author is the user who
  assigned Copilot to the alert (the `FACTORY_TOKEN` owner), not Copilot.
  Copilot appears as an assignee. Fix identifies the PR by a `copilot/` head,
  a Copilot assignee, a creation time after the assignment, and no `aw-demo`
  label yet. It takes the oldest match.

## PR size

The `PR size` check fails a factory PR whose additions plus deletions exceed
`lineBudget` (400) in `.github/aw-factory.json`. Files named
`package-lock.json` don't count. It runs only for heads `secfix/*` or
`copilot/*`; author doesn't matter. On other PRs the job is skipped, which
GitHub shows as a neutral check, not a failure.

## Cost caps

| Workflow | Per-run cap (`max-ai-credits`) | Daily cap (`max-daily-ai-credits`) |
|---|---|---|
| `Security Factory: Intake` | 10 | 100 |

Fix, Sync, CI, and PR size call no AI model themselves. Autofix and the
Copilot cloud agent run as GitHub features, outside these caps.
