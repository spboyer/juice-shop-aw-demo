---
name: "Security Factory: Intake"
description: Triage open code scanning and Dependabot alerts into at most four fix issues, then start one fix run per issue.
run-name: "Security Intake (c${{ github.run_number }})"

on:
  workflow_dispatch:
  schedule: every 6h

# Two intakes at once could both miss each other's issues and duplicate them.
concurrency:
  group: sec-intake
  cancel-in-progress: false
  job-discriminator: ${{ github.run_id }}

permissions:
  contents: read
  issues: read

engine: copilot
model: router/economy
timeout-minutes: 15
max-ai-credits: 10
max-daily-ai-credits: 100

# Alerts are filtered and deduplicated here, so the agent only ranks and writes.
# GITHUB_TOKEN can't read Dependabot alerts, so this step uses FACTORY_TOKEN.
steps:
  - name: Load alerts
    env:
      GH_TOKEN: ${{ secrets.FACTORY_TOKEN }}
    run: |
      set -euo pipefail
      dir=/tmp/gh-aw/alerts
      mkdir -p "$dir"
      cfg=.github/aw-factory.json

      gh issue list -R "$GITHUB_REPOSITORY" --label aw-demo --state all -L 500 --json number,state,body,labels \
        | jq '[.[] | {number, state, blocked: any(.labels[]; .name == "aw:blocked"),
                      findings: [(.body // "") | gsub("\\(at\\)"; "@") | scan("(?m)^Finding:[ \\t]*(\\S+)")[0]]}
              | select(.findings | length > 0)]' > /tmp/gh-aw/existing-findings.json

      gh api --paginate "repos/$GITHUB_REPOSITORY/code-scanning/alerts?ref=refs/heads/main&tool_name=CodeQL&per_page=100" --jq '.[]' \
        | jq -s --slurpfile cfg "$cfg" --slurpfile existing /tmp/gh-aw/existing-findings.json '
          {"critical": 4, "high": 3, "medium": 2, "low": 1} as $rank
          | $cfg[0].intake as $in
          | [$existing[0][].findings[]] as $known
          | [$existing[0][] | select(.state == "OPEN" and (.blocked | not)) | .findings[] | select(startswith("cs:")) | ltrimstr("cs:") | tonumber] as $open
          | [.[] | select(.number | IN($open[])) | .most_recent_instance.location.path] as $busy
          | [.[] | select(.state == "open")
              | {number, rule: .rule.id, severity: .rule.security_severity_level,
                 path: .most_recent_instance.location.path, line: .most_recent_instance.location.start_line,
                 message: .most_recent_instance.message.text, description: .rule.description}
              | select(($rank[.severity] // 0) >= $rank[$in.minSeverity])
              | select(.path as $p | any($in.excludePaths[]; . as $x | $p | startswith($x)) | not)
              | select(.path | IN($busy[]) | not)
              | select("cs:\(.number)" | IN($known[]) | not)]
          | sort_by(-$rank[.severity], .path, .number)' > "$dir/code-scanning.json"

      # Only direct dependencies whose fix keeps the declared major version: one version
      # bump. Transitive and major upgrades (Juice Shop pins some on purpose) need a person.
      gh api --paginate "repos/$GITHUB_REPOSITORY/dependabot/alerts?state=open&per_page=100" --jq '.[]' \
        | jq -s --slurpfile existing /tmp/gh-aw/existing-findings.json --slurpfile pkg package.json '
          {"critical": 4, "high": 3, "medium": 2, "low": 1} as $rank
          | (($pkg[0].dependencies // {}) + ($pkg[0].devDependencies // {})) as $declared
          | def major: ltrimstr("^") | ltrimstr("~") | split(".")[0];
          [$existing[0][].findings[]] as $known
          | ([$existing[0][] | select(.state == "OPEN" and (.blocked | not)) | .findings[] | select(startswith("dep:"))] | length > 0) as $copilotBusy
          | [.[] | select(.security_vulnerability.first_patched_version != null)
                 | select(.dependency.relationship == "direct")
                 | select(.dependency.manifest_path == "package.json" or .dependency.manifest_path == "package-lock.json")]
          | group_by([.dependency.package.ecosystem, .dependency.package.name, .dependency.manifest_path])
          | map({
              key: "dep:\(.[0].dependency.package.ecosystem)/\(.[0].dependency.package.name)@\(.[0].dependency.manifest_path)",
              package: .[0].dependency.package.name,
              manifest: .[0].dependency.manifest_path,
              scope: (if any(.[]; .dependency.scope == "runtime") then "runtime" else "development" end),
              relationship: .[0].dependency.relationship,
              declared: $declared[.[0].dependency.package.name],
              severity: (map(.security_vulnerability.severity) | max_by($rank[.])),
              alerts: (map(.number) | sort),
              vulnerable_range: (map(.security_vulnerability.vulnerable_version_range) | unique | join(" | ")),
              patched: (map(.security_vulnerability.first_patched_version.identifier) | max_by(split(".") | map(tonumber? // 0))),
              summary: (map(.security_advisory.summary) | unique | join("; "))})
          | map(select(.key | IN($known[]) | not))
          | map(select(.declared != null and (.declared | major) == (.patched | major)))
          | if $copilotBusy then [] else sort_by(-$rank[.severity], .package) end' > "$dir/dependabot.json"

      echo "Existing finding keys: $(jq -c '[.[].findings[]]' /tmp/gh-aw/existing-findings.json)"
      echo "Code scanning candidates: $(jq length "$dir/code-scanning.json")"
      echo "Dependabot candidate groups: $(jq length "$dir/dependabot.json")"

tools:
  github: false

# Safe outputs drop labels that don't exist yet, so the cycle label is made first.
# The sanitizer strips HTML comments and rewrites "x@y.json" to "x(at)y.json",
# so stamp_markers repairs the key lines, stamps the marker, adds the route
# label and starts one Security Factory: Fix run per new issue.
jobs:
  cycle_label:
    runs-on: ubuntu-latest
    permissions:
      issues: write
    steps:
      - name: Create the cycle label
        env:
          GH_TOKEN: ${{ github.token }}
          CYCLE: c${{ github.run_number }}
        run: gh label create "aw-cycle:$CYCLE" -R "$GITHUB_REPOSITORY" --color ededed --description "Security factory cycle $CYCLE" --force
  stamp_markers:
    needs: [safe_outputs]
    runs-on: ubuntu-latest
    permissions:
      issues: write
      actions: write
    steps:
      - name: Stamp markers and start fixes
        env:
          GH_TOKEN: ${{ github.token }}
          CYCLE: c${{ github.run_number }}
        run: |
          set -euo pipefail
          # Safe to rerun: each step checks its own result, so a partial earlier
          # run is finished instead of skipped.
          for number in $(gh issue list -R "$GITHUB_REPOSITORY" --label "aw-cycle:$CYCLE" --label aw-demo --state open -L 50 \
              --json number --jq '.[].number'); do
            gh issue view "$number" -R "$GITHUB_REPOSITORY" --json body,labels > /tmp/issue.json
            jq -r '.body // ""' /tmp/issue.json > /tmp/body.md
            sed -i -E '/^(Finding|Route|Alerts):/ s/\(at\)/@/g' /tmp/body.md
            finding=$(grep -oP '^Finding:\s*\K\S+' /tmp/body.md | head -n1 || true)
            route=$(grep -oP '^Route:\s*\K\S+' /tmp/body.md | head -n1 || true)
            alerts=$(grep -oP '^Alerts:\s*\K.*' /tmp/body.md | head -n1 | grep -oE '[0-9]+' | jq -sc . || true)

            if grep -q '<!-- aw-factory ' /tmp/body.md; then
              echo "#$number already has a marker"
            elif [ -n "$finding" ]; then
              marker=$(jq -cn --arg cycle "$CYCLE" --arg finding "$finding" --argjson issue "$number" \
                --arg route "$route" --argjson alerts "${alerts:-[]}" \
                '{v:1, cycle:$cycle, finding:$finding, issue:$issue, route:$route, alerts:$alerts, stack:null}')
              printf '\n\n<!-- aw-factory %s -->\n' "$marker" >> /tmp/body.md
              gh issue edit "$number" -R "$GITHUB_REPOSITORY" --body-file /tmp/body.md
              echo "Stamped #$number: $marker"
            fi

            case "$route" in
              autofix|copilot) gh issue edit "$number" -R "$GITHUB_REPOSITORY" --add-label "aw-route:$route" ;;
            esac

            # Fix runs are serialized per issue and skip issues that have a PR,
            # so starting one again is harmless.
            if jq -e '[.labels[].name] | index("aw:queued")' /tmp/issue.json > /dev/null \
               && ! grep -qE '^PR: #[0-9]+' /tmp/body.md; then
              gh workflow run sec-fix.yml -R "$GITHUB_REPOSITORY" -f issue_number="$number" -f cycle="$CYCLE"
              echo "Started Security Fix #$number"
            else
              echo "#$number isn't queued or already has a PR; no Fix run started"
            fi
          done

safe-outputs:
  needs: [cycle_label]
  create-issue:
    max: 4
    labels: [aw-demo, "aw:queued", "aw-cycle:c${{ github.run_number }}"]
    title-prefix: "[security] "
---

# Security intake

You triage open security alerts for OWASP Juice Shop into fix issues. You
don't fix code. GitHub's fixers do that after you: Copilot Autofix fixes code
scanning alerts and the Copilot cloud agent upgrades Dependabot packages.

## Input

A setup step already loaded, filtered, and deduplicated the alerts:

- `/tmp/gh-aw/alerts/code-scanning.json`: open CodeQL alerts at or above the
  minimum severity. Excluded paths, files with an open factory issue, and
  alerts that already have an issue are removed. Each entry has `number`,
  `rule`, `severity`, `path`, `line`, `message`, and `description`.
- `/tmp/gh-aw/alerts/dependabot.json`: open Dependabot alerts that have a fix,
  grouped by package and root manifest. One group is one upgrade. Only direct
  dependencies whose fix keeps the major version declared in `package.json`
  are listed. Each group has `key`, `package`, `manifest`, `scope`,
  `relationship`, `declared`, `severity`, `alerts`, `vulnerable_range`,
  `patched`, and `summary`.

Read `wip` in `.github/aw-factory.json` for your limits: `wip.autofix` code
scanning items and `wip.copilot` Dependabot groups. Use only these files. Don't
search issues or code.

## Steps

1. Pick at most `wip.autofix` code scanning alerts, highest severity first.
   Prefer alerts that one small change in one place can fix, such as a
   parameterized query or an escaped value. **Never pick two alerts with the
   same `path`.** Parallel fixes in one file would conflict.
2. Pick at most `wip.copilot` Dependabot groups, highest severity first.
   Prefer `runtime` scope. Every listed group is one version bump within the
   declared major version.
3. Create one issue per pick. Add no labels. Title: a short summary that
   names the problem and the place, for example `SQL injection in
   routes/login.ts (alert #78)` or `Upgrade jsonwebtoken to 9.0.0 (3 alerts)`.
   Write the body in exactly this shape, and end it with the three key lines:

   ```
   ## Why this one
   <1-3 sentences: why you picked it over the others, and why the fix is small>

   ## Alert
   <Code scanning: rule, severity, path:line, message, description.
   Dependabot: package, manifest, scope, severity, vulnerable range,
   patched version, summary, alert numbers.>

   ## Acceptance criteria
   <2-3 checkable bullets, for example "The query uses bound parameters" or
   "package-lock.json resolves jsonwebtoken to 9.0.0 or later". Always add
   "npx tsc --noEmit and eslint pass".>

   Finding: <key>
   Route: <route>
   Alerts: <numbers>
   ```

   - Code scanning: `Finding: cs:<number>`, `Route: autofix`,
     `Alerts: <number>`.
   - Dependabot: `Finding: <group key>` copied exactly, `Route: copilot`,
     `Alerts: <every alert number in the group, comma separated>`.

4. If both files are empty, or nothing qualifies, create nothing and call
   `noop` with the reason.
