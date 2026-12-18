// Behavior tests for the security factory canvas model: what a viewer reads on
// the board (headline, needs you, stages, alert rollup) for a fixture cycle and
// for a repo before its first cycle. Run with:
//   node --test ".github/extensions/aw-factory/tests/*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import fixture from "./fixtures/security-cycle.mjs";
import {
    buildRunDetail, buildState, configFromFile, deriveCycles, issueFields, kindOf, mergeConfig, parseMarker, parseResetPlan,
} from "../model.mjs";

const state = (raw = fixture.raw, extra = {}) => buildState({ ...raw, fixture: fixture.label, ...extra });
const clone = () => structuredClone(fixture.raw);
const item = (s, number) => s.items.items.find((i) => i.number === number);

// ------------------------------------------------ the fixture cycle

test("headline sums up the cycle in one sentence", () => {
    assert.equal(state().summary.headline,
        "Cycle c3: 4 alerts triaged into 4 issues, 3 PRs opened; 1 merged and 1 alert fixed in 13 min. 2 need you.");
});

test("each item lands in the stage a viewer expects", () => {
    const s = state();
    assert.deepEqual(s.items.items.map((i) => [i.number, i.route, i.stage]), [
        [21, "autofix", "fixed"],
        [22, "autofix", "gate"],
        [23, "autofix", "blocked"],
        [24, "copilot", "approval"],
    ]);
});

test("only the current cycle's issues are items; earlier cycles go to history", () => {
    const s = state();
    assert.equal(s.cycle.id, "c3");
    assert.ok(!s.items.items.some((i) => i.number === 18));
    assert.deepEqual(s.cycle.history.map((h) => [h.id, h.issues]), [["c2", 1]]);
});

test("needs you lists the blocked item and the held Copilot PR, each with a link", () => {
    const { entries, count } = state().summary.needsYou;
    assert.equal(count, 2);
    assert.deepEqual(entries.map((e) => e.kind).sort(), ["approval", "blocked"]);
    const blocked = entries.find((e) => e.kind === "blocked");
    assert.equal(blocked.text, "#23 blocked: no autofix available for this alert (js/xss-through-dom). A person needs to fix it.");
    assert.equal(blocked.url, "https://github.com/spboyer/juice-shop-aw-demo/issues/23");
    const approval = entries.find((e) => e.kind === "approval");
    assert.equal(approval.text, "#33 Copilot PR: approve workflow runs");
    assert.equal(approval.url, "https://github.com/spboyer/juice-shop-aw-demo/actions/runs/9100033");
    for (const e of entries) assert.match(e.url, /^https:\/\/github\.com\//);
});

test("a Copilot draft whose checks have run asks you to mark it ready", () => {
    const raw = clone();
    raw.runs.value = raw.runs.value.filter((r) => r.databaseId !== 9100033);
    const s = state(raw);
    assert.equal(item(s, 24).stage, "draft");
    const ready = s.summary.needsYou.entries.find((e) => e.kind === "ready");
    assert.equal(ready.text, "#33 Copilot draft done: mark ready for review");
    assert.equal(ready.url, "https://github.com/spboyer/juice-shop-aw-demo/pull/33");
});

test("an approved rerun replaces the held run, so approval is no longer needed", () => {
    const raw = clone();
    const held = raw.runs.value.find((r) => r.databaseId === 9100033);
    raw.runs.value.push({ ...held, databaseId: 9100034, conclusion: "success", createdAt: "2026-12-16T15:18:00Z", updatedAt: "2026-12-16T15:19:00Z" });
    const s = state(raw);
    assert.notEqual(item(s, 24).stage, "approval");
    assert.ok(!s.summary.needsYou.entries.some((e) => e.kind === "approval"));
});

test("without a readable timeline, a Copilot PR still marked [WIP] reads as fixing", () => {
    const raw = clone();
    delete raw.copilotWork;
    raw.prs.value.find((p) => p.number === 33).title = "[WIP] Upgrade jsonwebtoken";
    const s = state(raw);
    assert.equal(item(s, 24).stage, "fixing");
    assert.equal(item(s, 24).fixer.text, "Agent working on the draft");
});

test("a Copilot PR opened under the assigning user's name is still the Copilot route", () => {
    // Measured: the agent's PR is authored by the user who assigned it; Copilot is an assignee.
    const pr = item(state(), 24).pr;
    assert.equal(pr.author, "spboyer");
    assert.deepEqual(pr.assignees, ["Copilot"]);
    assert.equal(pr.route, "copilot");
    const raw = clone();
    raw.prs.value.find((p) => p.number === 33).labels = raw.prs.value.find((p) => p.number === 33).labels.filter((l) => !l.name.startsWith("aw-route:"));
    assert.equal(item(state(raw), 24).pr.route, "copilot", "the copilot/ head is enough without the route label");
});

test("the copilot_work timeline says whether the agent is on the PR now", () => {
    const raw = clone();
    raw.runs.value = raw.runs.value.filter((r) => r.databaseId !== 9100033);
    raw.copilotWork[33].value.push({ event: "copilot_work_started", at: "2026-12-16T15:19:00Z" });
    let s = state(raw);
    assert.equal(item(s, 24).stage, "fixing", "a new session started after the last finish");
    assert.ok(!s.summary.needsYou.entries.some((e) => e.number === 33));
    raw.copilotWork[33].value.push({ event: "copilot_work_finished", at: "2026-12-16T15:19:40Z" });
    raw.prs.value.find((p) => p.number === 33).title = "[WIP] Upgrade jsonwebtoken";
    s = state(raw);
    assert.equal(item(s, 24).stage, "draft", "finished beats a stale [WIP] title");
    assert.equal(item(s, 24).pr.copilot.sessions, 2);
});

test("a failing CI check on an open PR becomes a linked needs-you entry", () => {
    const raw = clone();
    const ci = raw.prs.value.find((p) => p.number === 32).statusCheckRollup[0];
    Object.assign(ci, { status: "COMPLETED", conclusion: "FAILURE" });
    const s = state(raw);
    assert.equal(item(s, 22).stage, "gate-failed");
    const failing = s.summary.needsYou.entries.find((e) => e.kind === "failing");
    assert.equal(failing.text, "#32 Build and lint server failing");
    assert.equal(failing.url, "https://github.com/spboyer/juice-shop-aw-demo/actions/runs/9100032");
});

test("stations follow alerts -> intake -> fix -> gate -> merged -> fixed with counts", () => {
    const s = state();
    assert.deepEqual(s.stations.map((x) => x.id), ["alerts", "intake", "fix", "gate", "merged", "fixed"]);
    const by = Object.fromEntries(s.stations.map((x) => [x.id, x]));
    assert.equal(by.alerts.statusText, "21 open");
    assert.equal(by.alerts.detail, "13 CodeQL · 8 Dependabot");
    assert.equal(by.intake.statusText, "Filed 4 issues, dispatched 4 fixes");
    assert.equal(by.gate.wip, 2);
    assert.equal(by.merged.statusText, "1 merged");
    assert.equal(by.fixed.statusText, "1 of 4 fixed");
});

test("alerts panel rolls up open alerts by source and severity, and this cycle's fixes", () => {
    const { open, cycle } = state().alerts;
    assert.equal(open.codeScanning.total, 13);
    assert.equal(open.codeScanning.bySeverity.critical, 2);
    assert.equal(open.codeScanning.bySeverity.other, 1, "a rule with no security severity is grouped as other");
    assert.equal(open.dependabot.total, 8);
    assert.equal(open.dependabot.bySeverity.medium, 3, "Dependabot moderate counts as medium");
    assert.deepEqual([cycle.total, cycle.fixed, cycle.open], [4, 1, 3]);
    assert.deepEqual(cycle.list.map((a) => [a.key, a.state]), [["cs:78", "fixed"], ["cs:81", "open"], ["cs:90", "open"], ["dep:12", "open"]]);
});

test("an alert flipping to fixed after merge moves the item to fixed and updates the headline", () => {
    const raw = clone();
    raw.prs.value.find((p) => p.number === 32).state = "MERGED";
    raw.prs.value.find((p) => p.number === 32).mergedAt = "2026-12-16T15:18:00Z";
    const s1 = state(raw);
    assert.equal(item(s1, 22).stage, "merged");
    assert.equal(item(s1, 22).stageText, "Merged, awaiting rescan");
    raw.alertStates["cs:81"].value = { ...raw.alertStates["cs:81"].value, state: "fixed", fixedAt: "2026-12-16T15:19:30Z" };
    const s2 = state(raw);
    assert.equal(item(s2, 22).stage, "fixed");
    assert.match(s2.summary.headline, /2 merged and 2 alerts fixed in 20 min/);
});

test("an alert missing from the open list without a state read stays open when it is still listed", () => {
    const raw = clone();
    delete raw.alertStates["cs:81"];
    const a = item(state(raw), 22).alerts[0];
    assert.equal(a.state, "open");
    assert.equal(a.severity, "critical");
});

test("fixer column says who is fixing and how it is going", () => {
    const s = state();
    assert.equal(item(s, 21).fixer.name, "Copilot Autofix");
    assert.equal(item(s, 24).fixer.name, "Copilot cloud agent");
    assert.equal(item(s, 24).fixer.text, "Agent done: draft PR #33");
    assert.equal(item(s, 24).agentRun.id, 8800133, "the agent run links through the PR head branch");
});

test("lanes show every fixer run on one axis, including the Copilot agent", () => {
    const { lanes, axis } = state().lanes;
    assert.equal(lanes.length, 5);
    assert.ok(lanes.some((l) => l.kind === "agent" && l.route === "copilot"));
    assert.ok(axis.start <= axis.end);
    assert.equal(state().signals.peak.peak, 4, "four fixers ran at once");
});

test("intake cost is reported per fixed alert from gh-aw records only", () => {
    const { cost } = state().summary;
    assert.equal(cost.status, "measured");
    assert.equal(cost.aic, 3.4);
    assert.equal(cost.perFixedAlert, 3.4);
});

test("token totals count tokens, not model requests", () => {
    assert.equal(state().usage.total.tokens, 182_400 + 6_900 + 121_000);
});

test("an intake run whose gh-aw record never arrives shows as unavailable, not collecting", () => {
    const { 8800030: _dropped, ...records } = fixture.raw.usage.records;
    const raw = { ...fixture.raw, usage: { ...fixture.raw.usage, records, exhausted: [8800030] } };
    assert.equal(state(raw).summary.cost.status, "unavailable");
});

test("intake policy is read from the gh-aw workflow frontmatter", () => {
    const { intake } = state().policy;
    assert.equal(intake.model, "claude-sonnet-4.5");
    assert.equal(intake.timeoutMinutes, 15);
    assert.equal(intake.maxIssues, 4);
    assert.equal(intake.maxAiCredits.value, 10);
});

test("run detail for the drawer includes jobs and steps", () => {
    const detail = buildRunDetail(fixture.raw, 8800133);
    assert.equal(detail.kind, "agent");
    assert.equal(detail.jobs[0].steps.length, 4);
    assert.equal(buildRunDetail(fixture.raw, 1), null);
});

// ------------------------------------------------ before the first cycle

test("before the first intake run the board shows alerts waiting and no items", () => {
    const raw = clone();
    raw.issues.value = [];
    raw.prs.value = [];
    raw.runs.value = [];
    const s = state(raw);
    assert.equal(s.summary.headline, "No cycle yet: 21 open alerts waiting for intake.");
    assert.equal(s.cycle.id, null);
    assert.equal(s.items.items.length, 0);
    assert.equal(s.items.panel.status, "empty");
    assert.equal(s.alerts.open.codeScanning.total, 13);
    assert.equal(s.summary.needsYou.count, 0);
    assert.equal(s.overall, "idle");
});

// ------------------------------------------------ after a reset

const resetRun = (databaseId, displayTitle, createdAt, conclusion = "success") => ({
    databaseId, number: databaseId % 1000, workflowName: "Security Factory: Reset", displayTitle, status: "completed", conclusion,
    createdAt, startedAt: createdAt, updatedAt: createdAt, url: `https://github.com/spboyer/juice-shop-aw-demo/actions/runs/${databaseId}`,
    event: "workflow_dispatch", headBranch: "main",
});

test("an applied reset after the last intake shows the ready state until the next intake", () => {
    const raw = clone();
    raw.runs.value.push(resetRun(8800901, "Security Factory: Reset (dry run)", "2026-12-16T15:17:00Z"));
    assert.equal(state(raw).cycle.id, "c3", "a dry run changes nothing");
    raw.runs.value.push(resetRun(8800902, "Security Factory: Reset (apply)", "2026-12-16T15:18:00Z", "failure"));
    assert.equal(state(raw).cycle.id, "c3", "a failed reset does not end the cycle");

    raw.runs.value.push(resetRun(8800903, "Security Factory: Reset (apply)", "2026-12-16T15:19:00Z"));
    const s = state(raw);
    assert.equal(s.cycle.id, null);
    assert.equal(s.items.items.length, 0);
    assert.equal(s.summary.headline, "Ready for a new cycle: 21 open alerts waiting for intake.");
    assert.equal(s.overall, "idle");
    assert.equal(s.overallNote, "Reset; waiting for the next intake run");
    assert.deepEqual(s.cycle.history.map((h) => h.id), ["c3", "c2"], "earlier cycles keep their totals");
    assert.equal(s.cycle.history[0].end, "2026-12-16T15:19:00Z", "the reset ends c3");

    raw.runs.value.push({ ...raw.runs.value[1], databaseId: 8800040, number: 4, displayTitle: "Security Intake (c4)", createdAt: "2026-12-16T15:19:30Z" });
    assert.equal(state(raw).cycle.id, "c4", "the next intake starts a new cycle");
});

test("parseResetPlan counts the dry run's timestamped plan lines and ignores the echoed script", () => {
    const log = [
        "2026-12-17T02:32:39.1Z   core.info(`${dryRun ? \"[dry run] \" : \"\"}${description}`);",
        "  echo \"${prefix}Restore $path from $BASELINE_TAG ($status)\"",
        "2026-12-17T02:32:40.1Z [dry run] Cancel Security Factory: Fix run 9 (in_progress)",
        "2026-12-17T02:32:40.2Z [dry run] Unassign Copilot from Dependabot alert #32 (issue #6)",
        "2026-12-17T02:32:40.3Z [dry run] Close PR #9",
        "2026-12-17T02:32:40.4Z [dry run] Delete branch secfix/c1-i5-cs71 (head of PR #9)",
        "2026-12-17T02:32:40.5Z [dry run] Close issue #5",
        "2026-12-17T02:32:40.6Z [dry run] Relabel issue #5: remove aw-demo, aw:pr-opened; add aw-demo-archived",
        "2026-12-17T02:32:41.0Z \x1b[36;1m[dry run] Restore routes/search.ts from juice-shop-baseline (M)\x1b[0m",
        "2026-12-17T02:32:41.1Z [dry run] Open reset PR from reset/c3: chore(reset): restore the Juice Shop baseline (auto-merge, squash)",
    ].join("\n");
    const plan = parseResetPlan(log);
    assert.equal(plan.actions.length, 8);
    assert.deepEqual(plan.counts, { runs: 1, alerts: 1, prs: 1, branches: 1, issues: 1, archived: 1, files: 1, other: 1 });
    assert.equal(plan.actions[6].text, "Restore routes/search.ts from juice-shop-baseline (M)");
    assert.equal(parseResetPlan("2026-12-17T02:32:41Z Cleaning up orphan processes").nothing, true);
});

test("an unreadable alert source marks the panel unavailable instead of showing zero alerts as fact", () => {
    const raw = clone();
    raw.alerts.codeScanning = { ok: false, at: raw.now, error: "code scanning alerts: HTTP 403" };
    raw.alerts.dependabot = { ok: false, at: raw.now, error: "Dependabot alerts: HTTP 403" };
    const s = state(raw);
    assert.equal(s.alerts.panel.status, "unavailable");
    assert.equal(s.stations[0].statusText, "Alerts unavailable");
});

// ------------------------------------------------ contract and config

test("the issue marker and body lines both carry the contract", () => {
    const body = '<!-- aw-factory {"v":1,"cycle":"c3","finding":"cs:78","issue":12,"route":"autofix","alerts":[78],"stack":null} -->\n\nFinding: cs:78\nRoute: autofix\nAlerts: 78\nPR: #40';
    assert.deepEqual(parseMarker(body), { v: 1, cycle: "c3", finding: "cs:78", issue: 12, route: "autofix", alerts: [78], pr: null });
    assert.deepEqual(issueFields(body), { finding: "cs:78", route: "autofix", alerts: [78], pr: 40 });
    assert.equal(parseMarker("```\n<!-- aw-factory {\"v\":1} -->\n```"), null, "a marker inside a code fence is ignored");
    assert.equal(parseMarker('<!-- aw-factory {"v":2} -->').invalid, true);
    assert.equal(issueFields("Finding: dep:npm/jsonwebtoken(at)package.json\nRoute: copilot\nAlerts: 12, 13").finding,
        "dep:npm/jsonwebtoken@package.json", "gh-aw's (at) sanitizing is undone");
});

test("cycles come from intake run names", () => {
    const runs = [
        { workflowName: "Security Factory: Intake", displayTitle: "Security Intake (c7)", createdAt: "2026-12-16T10:00:00Z", databaseId: 1, number: 7 },
        { workflowName: "Security Factory: Fix", displayTitle: "Security Fix #3", createdAt: "2026-12-16T10:01:00Z", databaseId: 2 },
    ];
    assert.deepEqual(deriveCycles(runs).map((c) => c.id), ["c7"]);
    assert.equal(kindOf(runs[1]), "fix");
    assert.equal(kindOf({ workflowName: "Running Copilot cloud agent" }), "agent");
    assert.equal(kindOf({ workflowName: "Juice Shop CI" }), "ci");
});

test("config falls back to defaults when the file is missing and reads the canvas section when present", () => {
    const defaults = mergeConfig();
    assert.equal(defaults.labels.demo, "aw-demo");
    assert.equal(defaults.workflows.intake, "Security Factory: Intake");
    const fromFile = configFromFile({
        lineBudget: 400,
        wip: { autofix: 3, copilot: 1 },
        canvas: {
            wipLimit: 6,
            lineBudget: 250,
            workflows: { intake: "Intake X", fix: "Fix X", sync: "Sync X", ci: "Other CI", prSize: "Size X" },
            labels: { item: "sec-demo", queued: "q", prOpened: "p", blocked: "b", cyclePrefix: "cy:", routePrefix: "rt:" },
            alerts: { codeScanning: true, dependabot: false },
        },
    });
    assert.equal(fromFile.wipLimit, 6);
    assert.equal(fromFile.lineBudget, 250, "the canvas section wins over shared keys");
    assert.deepEqual(fromFile.workflows.ci, ["Other CI"]);
    assert.equal(fromFile.workflows.sizeCheck, "Size X");
    assert.equal(fromFile.labels.demo, "sec-demo");
    assert.equal(fromFile.labels.cyclePrefixes[0], "cy:", "the configured cycle prefix is read first");
    assert.equal(fromFile.alerts.dependabot, false);
});

test("a canvas config with Dependabot off shows that source as off, not as zero", () => {
    const s = state({ ...clone(), config: configFromFile({ canvas: { alerts: { codeScanning: true, dependabot: false } } }) });
    assert.equal(s.alerts.open.dependabot.status, "off");
});
