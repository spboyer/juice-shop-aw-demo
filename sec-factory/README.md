# Security factory

This repository runs a small security factory. It turns open code scanning
and Dependabot alerts into fix pull requests, and each alert closes when its
PR merges. GitHub's own fixers write the code: Copilot Autofix for code
scanning alerts and the Copilot cloud agent for dependency upgrades. An
agentic workflow only decides which alerts to work on next.

OWASP Juice Shop is vulnerable on purpose, so it always has alerts to work
on. See [CONTRACT.md](CONTRACT.md) for the labels, markers, and names that
scripts and the canvas read.

## How it works

```
Code scanning + Dependabot alerts
        │
        ▼
Security Factory: Intake   (gh-aw agent, on demand or every 6 hours)
  picks ≤3 code scanning alerts in different files + ≤1 Dependabot package,
  opens one issue per pick, starts one Fix run per issue
        │
        ▼
Security Factory: Fix      (Actions, one run per issue)
  ├─ Route: autofix  → Copilot Autofix → branch secfix/… → PR, auto-merge on
  └─ Route: copilot  → assign the Copilot cloud agent to the alert → draft PR
        │
        ▼
Juice Shop CI + PR size    (required checks)
        │
        ▼
merge → CodeQL / Dependabot rescan → alert fixed
        │
        ▼
Security Factory: Sync     (Actions, on PR ready or closed)
  closes the issue, or marks it blocked if the PR closed without merging
```

Each issue tracks one fix and ends with three lines that the scripts read:

```
Finding: cs:78
Route: autofix
Alerts: 78
```

A Dependabot issue covers every open alert for one package in the root
lockfile, because one upgrade fixes them all:

```
Finding: dep:npm/jsonwebtoken@package-lock.json
Route: copilot
Alerts: 12, 13, 15
```

## Where each part runs

| Part | File | Runs on |
|---|---|---|
| Alerts | CodeQL default setup, Dependabot alerts | GitHub platform |
| Intake | [`sec-intake.md`](../.github/workflows/sec-intake.md), compiled to `sec-intake.lock.yml` | GitHub Actions, as a [gh-aw](https://github.github.com/gh-aw/) agentic workflow (Copilot engine) |
| Fix | [`sec-fix.yml`](../.github/workflows/sec-fix.yml) | GitHub Actions, plain bash |
| Sync | [`sec-sync.yml`](../.github/workflows/sec-sync.yml) | GitHub Actions, plain bash |
| Merge gate | [`ci.yml`](../.github/workflows/ci.yml), [`pr-size.yml`](../.github/workflows/pr-size.yml), ruleset `factory-gate` | GitHub Actions and the GitHub platform |
| Fixers | Copilot Autofix, Copilot cloud agent | GitHub platform (Copilot) |
| Config | [`aw-factory.json`](../.github/aw-factory.json) | Read by every workflow at run time |
| Canvas (optional) | The AW Factory canvas extension, added separately | Copilot app, on your machine, with your `gh` login |

Intake is the only agentic workflow. It's capped at 10 AI Credits a run and
100 a day. Autofix and the Copilot cloud agent run as GitHub features,
outside those caps.

## Set up

You need admin access to the repository. Do these once.

1. **Turn on the alert sources.** In **Settings → Advanced Security**, turn
   on Dependabot alerts and CodeQL default setup. Turn on Copilot Autofix for
   code scanning.
2. **Turn on the Copilot cloud agent** for the repository.
3. **Create `COPILOT_GITHUB_TOKEN`.** This fine-grained token pays for the
   intake agent's model calls. [Create it with the
   permissions filled in](https://github.com/settings/personal-access-tokens/new?name=COPILOT_GITHUB_TOKEN&description=GitHub+Agentic+Workflows+-+Copilot+engine+authentication&user_copilot_requests=read),
   then save it as a repository secret:

   ```sh
   gh secret set COPILOT_GITHUB_TOKEN -R spboyer/juice-shop-aw-demo
   ```

4. **Create `FACTORY_TOKEN`.** The workflows use this fine-grained token to
   read Dependabot alerts, request Autofix, assign Copilot, open PRs, and
   turn on auto-merge. `GITHUB_TOKEN` can't read Dependabot alerts, and a PR
   it opens or merges starts no CI or CodeQL. [Create it with the
   permissions filled in](https://github.com/settings/personal-access-tokens/new?name=juice-shop+FACTORY_TOKEN&description=Security+factory%3A+alerts%2C+Autofix%2C+PRs%2C+Copilot+assignment&expires_in=30&actions=write&contents=write&issues=write&pull_requests=write&security_events=write&vulnerability_alerts=write).
   Under **Repository access**, choose **Only select repositories:
   juice-shop-aw-demo**. Then save it:

   ```sh
   gh secret set FACTORY_TOKEN -R spboyer/juice-shop-aw-demo
   ```

5. **Allow auto-merge.** Turn on squash merge, auto-merge, and automatic
   branch deletion:

   ```sh
   gh api -X PATCH repos/spboyer/juice-shop-aw-demo \
     -F allow_squash_merge=true -F allow_auto_merge=true -F delete_branch_on_merge=true
   ```

6. **Add the merge gate.** In **Settings → Rules → Rulesets**, create a
   branch ruleset named `factory-gate` that targets `main` and requires the
   status checks `Build and lint server` and `PR size`. Leave "Require
   branches to be up to date before merging" off. Intake keeps parallel fixes
   in different files, so they don't need a rebase.
7. **Create the labels** if they don't exist yet: `aw-demo`, `aw:queued`,
   `aw:pr-opened`, `aw:blocked`, `aw-route:autofix`, and `aw-route:copilot`.
   Intake creates each `aw-cycle:c<n>` label itself.

## Run a cycle

Start intake from the Actions tab (**Security Factory: Intake → Run
workflow**) or from a terminal:

```sh
gh workflow run sec-intake.lock.yml -R spboyer/juice-shop-aw-demo
```

Intake also runs every 6 hours. Each run is one cycle, named `c<run number>`.
Within a few minutes you'll see:

1. Up to four `[security]` issues labeled `aw-demo`, `aw:queued`, and
   `aw-cycle:c<n>`. Each explains under **Why this one** why the agent picked
   it.
2. One **Security Fix #&lt;issue&gt;** run per issue.
3. For each code scanning issue, a `fix(security): …` PR from a `secfix/…`
   branch with auto-merge on. It merges when both checks pass, and the issue
   closes.
4. For the Dependabot issue, a draft PR from the Copilot cloud agent, linked
   from the issue's `PR:` line.

If nothing qualifies, intake opens no issues and the run ends with a no-op.

## Where a person decides

- **Copilot PRs need two clicks.** Click **Approve and run workflows** on the
  PR so CI runs, unless you turned off "Require approval for workflow runs"
  in the Copilot cloud agent settings. Then click **Ready for review**. Sync
  turns on auto-merge when you do.
- **Autofix PRs merge on their own** when `autoMerge` is `true` in
  `aw-factory.json`. Set it to `false` to review every PR before it merges.
- **Blocked issues** (`aw:blocked`) carry a comment that says why. Fix the
  cause, remove `aw:blocked`, add `aw:queued`, and run **Security Factory:
  Sync** to try again.

## Reset and run again

**Security Factory: Reset** returns the demo to its starting point. Run it
from the canvas **Reset** button, or from the Actions tab with `dry_run` off.
A dry run, the default, lists every change in the run summary and changes
nothing.

An applied reset:

1. Cancels running Intake, Fix and Sync runs.
2. Takes Copilot off the Dependabot alerts the factory assigned. Fix skips the
   assignment when Copilot is already assigned, so a stale one would stall the
   next cycle.
3. Closes factory PRs and deletes their `secfix/*` and `copilot/*` branches.
4. Closes factory issues and relabels them `aw-demo-archived`. Intake and the
   canvas ignore archived issues, so their findings are free again.
5. Opens a PR labeled `aw-reset` that puts the app code back to the
   `juice-shop-baseline` tag. `.github/`, `sec-factory/` and the repo docs
   stay. The PR passes the same gate and auto-merges.

When the code is back on `main`, CodeQL rescans it and the fixed code scanning
alerts reopen. Dependabot reopens alerts when the restored lockfile brings a
vulnerable version back (unverified: not yet observed in this repo).

With `restart_intake` on, the reset waits up to 15 minutes for the PR to
merge, up to 15 minutes for CodeQL to analyze the merge commit, then 60
seconds, and then starts Intake. A new cycle begins. The canvas shows the
backlog from the reset until that intake run.

## Configure

All settings live in [`.github/aw-factory.json`](../.github/aw-factory.json)
and are read at run time, so a change takes effect on the next run.

| Setting | Default | Effect |
|---|---|---|
| `wip.autofix` | `3` | Code scanning issues per cycle |
| `wip.copilot` | `1` | Dependabot issues per cycle. Intake adds none while one is still open and not blocked. |
| `intake.minSeverity` | `high` | Lowest code scanning severity intake considers |
| `intake.excludePaths` | `test/`, `frontend/`, `data/static/` | Path prefixes intake skips |
| `lineBudget` | `400` | Most changed lines a factory PR may have. `package-lock.json` doesn't count. |
| `autoMerge` | `true` | Turn on auto-merge for factory PRs |

## Limitations

- **The gate is build and lint, not tests.** Juice Shop's tests assert that
  its vulnerabilities work. A correct fix breaks them (for example
  `test/api/login.test.ts` expects the SQL injection login to succeed). So
  CI runs `tsc --noEmit` and ESLint on the server code only. A fix can pass
  the gate and still change behavior.
- **Autofix isn't available for every alert.** If GitHub can't generate a
  fix, the issue is marked blocked.
- **The Copilot PR link is a best guess.** Copilot picks its own branch name
  and rewrites the PR description. The PR is authored by you (the
  `FACTORY_TOKEN` owner), not Copilot; Copilot is an assignee. Fix links the
  oldest open PR on a `copilot/` branch with a Copilot assignee, created after
  the assignment and not yet labeled `aw-demo`. Intake keeps at most one Dependabot issue open at a
  time so this match stays unambiguous.
- **Alerts don't trigger workflows.** GitHub has no workflow event for a new
  alert, so intake runs on a schedule or by hand.
- **An over-budget PR only fails its check.** Nothing labels the issue
  blocked; a person splits or closes the PR.
- **gh-aw rewrites `@` in agent output.** Its sanitizer turns
  `name@package-lock.json` into `name(at)package-lock.json`. The scripts
  repair it on the `Finding:`, `Route:`, and `Alerts:` lines.
- **Dependabot groups use the root manifest only.** Alerts without a fixed
  version, and alerts in `frontend/`, are skipped.
- **Dependabot groups are one version bump.** Intake lists only direct
  dependencies whose fix keeps the major version declared in `package.json`.
  A transitive package (lodash 2.4.2 comes in through `sanitize-html`) or a
  major upgrade (`jsonwebtoken` 0.4.0 to 9) needs its parent or the app
  changed, and Juice Shop pins some of these on purpose for its challenges.
  On the first cycle, the Copilot cloud agent declined such a lodash upgrade
  and asked for a decision instead.
- **A blocked issue frees its slot.** An `aw:blocked` issue has no change in
  flight, so it doesn't count toward `wip.copilot` or hold its file.
