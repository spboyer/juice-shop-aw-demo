# Security Factory canvas

A read-only operations view of the security factory. It shows which open
code scanning and Dependabot alerts the factory is working on, which fixer
is on each one, what the gates say, what merged, and which alerts are now
fixed. When several fixes run at once, each one gets a lane on a shared clock,
so the parallel work is easy to see. The canvas reads everything live from
GitHub with your `gh` auth and writes nothing.

It runs in two places from the same code:

- **Copilot app canvas** `aw-factory` (`extension.mjs`), with an optional
  `repo` input (`owner/repo`, default `spboyer/juice-shop-aw-demo`).
- **Standalone preview** (`preview.mjs`) in any browser, for screenshots and
  demos.

## What it shows

| Area | Contents |
|---|---|
| Header | Repository, current cycle (linked to its intake run), collection time, overall status (*Working*, *Needs you*, *Delivered*, *Idle* or *Data unavailable*), and whether `.github/aw-factory.json` or the defaults are in use |
| Executive summary | One sentence for the cycle, for example *Cycle c3: 4 alerts triaged into 4 issues, 3 PRs opened; 1 merged and 1 alert fixed in 13 min. 2 need you.* Then **Delivered** (alerts fixed, PRs merged), **In progress** (fixers running, PRs in a gate), **Needs you** (every entry a link) and **Cost** (intake AI credits per fixed alert) |
| Signals | Alerts fixed, PRs merged, lead time (issue filed to alert fixed, median), needs you, fixers running of the WIP limit, peak parallel fixes |
| Policy | Intake model, issue and dispatch caps, AI credit cap and timeout from the gh-aw frontmatter; per-route fixer limits; the gates and line budget |
| Now / next / needs you | What is running, what happens next, and what is waiting on a person |
| Flow | Alerts → Intake (gh-aw) → Fix (Autofix or Copilot, with route counts) → Gate (CI, PR size) → Merged → Alert fixed. Each station shows its count, status and any stop |
| Fixes in parallel | One lane per fix run and per Copilot cloud agent session on a shared time axis, tagged with its route and the alert's severity. Overlapping lanes are the parallelism; the header shows the peak |
| Work items | One row per issue: route, alerts and severity, fixer and its status, PR, gate, stage, alert state and elapsed time |
| Security alerts | Open alerts by source and severity right now, then this cycle's alerts with their current state (open or fixed) |
| AI credits | Intake usage from `gh aw logs`. Copilot Autofix and the Copilot cloud agent are billed through Copilot, not gh-aw, so they are not counted here |
| Earlier cycles | Issues, PRs and merges per earlier cycle |
| Details drawer | Click any station, lane, item or PR: run steps and timings, the item's lineage (alert → intake → issue → fixer → PR → merge → alert fixed), PR checks, and approve or mark-ready links |

Deep links: append `#run:<id>`, `#item:<n>`, `#pr:<n>` or `#station:<id>`.

### Needs you

A Copilot-route fix has two human gates, and both are listed with a link:

- **Workflow runs awaiting approval.** GitHub holds Actions runs on a Copilot
  PR until a person approves them (runs with status or conclusion
  `action_required`).
- **Draft ready for review.** When the agent finishes and its checks have
  run, the draft PR needs *Ready for review*.

Blocked issues (`aw:blocked`, for example *no autofix available*) and failing
CI or PR size checks are listed too.

### Rules the view follows

- **Read only, except Reset.** No dispatch or merge actions. **Reset** starts
  a dry run of *Security Factory: Reset* and shows its plan. Typing `reset`
  applies it, optionally restarting intake. Reset is off in fixture mode, and
  the server only accepts it with the per-process token the page holds. After
  an applied reset the canvas shows the backlog until the next intake run.
- **The alert is the finish line.** An item is done when its alert reads
  `fixed`, not when its PR merges.
- **Every panel states its data.** Each panel header shows *Live*, *No data
  yet*, *Partial* or *Unavailable*. A failed `gh` call or an unreadable alert
  source never renders as zero alerts.
- **Measured only.** AI credits come only from gh-aw records; nothing is
  estimated.
- **Text, not color alone.** Every status is a text badge. Light and dark
  themes follow the host, or `?theme=dark` / `?theme=light`.

## Data contract

The canvas parses labels, run names and the hidden marker, never prose.

- Labels: `aw-demo`, `aw:queued`, `aw:pr-opened`, `aw:blocked`,
  `aw-cycle:<cycle>`, `aw-route:autofix|copilot`.
- Issue marker, stamped by the intake post-job:
  `<!-- aw-factory {"v":1,"cycle":"c3","finding":"cs:78","issue":12,"route":"autofix","alerts":[78],"stack":null} -->`.
  Without a marker the canvas falls back to the `Finding:`, `Route:` and
  `Alerts:` lines in the issue body. `cs:<n>` is a code scanning alert,
  `dep:<n>` a Dependabot alert.
- Runs: intake `Security Intake (c<n>)` (the cycle id comes from here), fix
  `Security Fix #<issue>`, the agent `Running Copilot cloud agent`, then
  `Juice Shop CI`, `PR size` and `Security Factory: Sync`.
- PRs: Autofix PRs on `secfix/<cycle>-i<issue>-cs<alert>` carry a marker
  naming the issue. Copilot PRs on `copilot/*` are joined through the
  issue, which names its PR in the marker `pr` field or a `PR: #<n>` line. A PR
  is factory work only on one of those branches and with the `aw-demo` label
  or a link from a factory issue.
- Copilot PRs are authored by the user who assigned the agent; Copilot is an
  assignee. Route never comes from the author. Whether the agent is working
  comes from the PR's `copilot_work_started` / `copilot_work_finished`
  timeline events (open Copilot PRs only, up to 6), with a `[WIP]` title as the
  fallback when the timeline can't be read.
- Alerts: open lists from `code-scanning/alerts` and `dependabot/alerts`, and
  the current state of each cycle alert by number.

## Configuration

The canvas reads `.github/aw-factory.json` from the default branch. Top-level
keys are shared with the workflows; keys under `canvas` override them for the
canvas only. Without the file it uses these defaults:

```json
{
  "canvas": {
    "wipLimit": 4,
    "lineBudget": 400,
    "workflows": {
      "intake": "Security Factory: Intake",
      "fix": "Security Factory: Fix",
      "sync": "Security Factory: Sync",
      "ci": "Juice Shop CI",
      "prSize": "PR size"
    },
    "labels": {
      "item": "aw-demo", "queued": "aw:queued", "prOpened": "aw:pr-opened",
      "blocked": "aw:blocked", "cyclePrefix": "aw-cycle:", "routePrefix": "aw-route:"
    }
  }
}
```

`wip` (`{"autofix": 3, "copilot": 1}`) and `autoMerge` come from the shared
top-level keys. `alerts` (`{"codeScanning": true, "dependabot": true}`) turns
a source off; an off source shows as *off*, not as zero.

## Standalone preview

Requires Node 20 or later and an authenticated `gh` CLI with the gh-aw
extension (`gh extension install github/gh-aw`). Reading Dependabot alerts
needs a token with `security_events` / Dependabot alerts access.

```powershell
# Live data, loopback only
node .github/extensions/aw-factory/preview.mjs --repo spboyer/juice-shop-aw-demo --port 4317

# Labeled synthetic fixture: 3 Autofix items and 1 Copilot item in mixed
# states. The page shows a permanent "Fixture data" banner and doesn't poll.
node .github/extensions/aw-factory/preview.mjs --fixture .github/extensions/aw-factory/tests/fixtures/security-cycle.mjs --port 4318
```

Then open `http://127.0.0.1:4317/`. The server binds to `127.0.0.1` only and
rejects other `Host` headers.

## Collection and caching

`data.mjs` runs `gh` and caches results so refreshing respects rate limits:

- Issue, PR and run lists share one 15-second window per repository.
- Jobs for active runs refresh every 10 seconds; finished runs' jobs are kept.
- Open alert lists refresh every 5 minutes; the state of this cycle's alerts
  every 30 seconds.
- `gh aw logs` runs in the background for finished intake runs, at most
  twice per run.
- At most four `gh` processes run at once. Results persist in
  `%LOCALAPPDATA%/aw-factory-cache/<owner>__<repo>/` on Windows, or
  `$XDG_CACHE_HOME` (default `~/.cache`) elsewhere. The cache stays out of the
  shared temp directory.

The page refreshes every 15 seconds while work is active and every 45 seconds
when idle.

## Files

| File | Role |
|---|---|
| `extension.json`, `extension.mjs` | Copilot app canvas registration and the `refresh` action |
| `server.mjs` | Read-only loopback HTTP server shared by the canvas and the preview |
| `preview.mjs` | Standalone preview command |
| `data.mjs` | `gh` and gh-aw collection and caching |
| `model.mjs` | Pure functions that turn raw data into the view state |
| `page.html` | The UI |
| `tests/` | `node:test` tests and the labeled fixture |

## Tests

```powershell
node --test ".github/extensions/aw-factory/tests/*.test.mjs"
```

The tests check what a viewer sees from the fixture and edge cases: the
headline, the stage of each item, *Needs you* entries and their links
(blocked item, workflow approval, mark ready, failing CI), station counts,
the alert roll-up and the alert-fixed transition, lanes for both routes,
intake cost and policy, the pre-first-cycle board, an unreadable or disabled
alert source, the marker contract, cycles and configuration defaults.
