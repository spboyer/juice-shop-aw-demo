// Unit tests for the canvas model. Run: node --test .github/extensions/aw-factory/tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import fixture from "./fixtures/parallel-stack.mjs";
import {
    branchInfo, buildRunDetail, buildStacks, buildState, configFromFile, cycleFromLabels, deriveCycles, dispatchWaves, findingKey, findingLines, intakeOutcome,
    isFactoryPr, kindOf, legacyFindingKey, lineageFromLogs, markerStatus, mergeConfig, panelState, parseCredits, parseFrontmatter, parseMarker, parseResetPlan,
    peakConcurrency, policyOf, prChecks, rollupUsage, shapePr, slimLogsRecord, stackCiIssueFromTitle, usageOf, workerIssueFromTitle, workerOutcome,
    toolRecommendation, packageChanges, deliveryOf,
} from "../model.mjs";

const fixtureState = () => buildState({ ...fixture.raw, fixture: fixture.label });

test("configFromFile reads the shared .github/aw-factory.json shape and its canvas aliases", () => {
    const config = configFromFile({
        lineBudget: 300, maxParts: 3, wipLimit: 2,
        scope: { allowedFiles: ["src/Lib/**", "Directory.Packages.props"] },
        canvas: {
            workflows: { ci: "Lib CI", prSize: "Size gate" },
            labels: { item: "factory", cyclePrefix: "wave:" },
            assessment: { fallbackDir: "docs/assessment" },
        },
    });
    assert.deepEqual([config.lineBudget, config.maxParts, config.wipLimit], [300, 3, 2]);
    assert.deepEqual(config.allowedFiles, ["src/Lib/**", "Directory.Packages.props"]);
    assert.deepEqual(config.workflows.ci, ["Lib CI"]);
    assert.equal(config.workflows.sizeCheck, "Size gate");
    assert.equal(config.labels.demo, "factory");
    assert.equal(config.labels.cyclePrefixes[0], "wave:");
    assert.equal(config.assessment.committedPath, "docs/assessment");
    assert.equal(cycleFromLabels(["wave:w3"], config.labels.cyclePrefixes), "w3");
    assert.equal(mergeConfig().allowedFiles, null, "no scope declared, no path claim");
});

test("a delivered change that differs from the tool's recommendation is shown with nuget.org's reason", () => {
    // Recorded from the assessment report and the diff of PR #47 (cycle c10).
    const xunit = { location: { snippet: "xunit, 2.9.0\n\nRecommendation:\n\nThis package will only be updated for security issues.\nRemove xunit, and replace with new package xunit, 2.9.3", properties: { PackageId: "xunit", PackageVersion: "2.9.0", PackageNewVersion: null } } };
    const rec = toolRecommendation(xunit);
    assert.deepEqual(rec, { kind: "package", id: "xunit", from: "2.9.0", toId: "xunit", toVersion: "2.9.3" });
    const files = [
        { filename: "Directory.Packages.props", patch: "@@ -165,7 +165,8 @@\n-    <PackageVersion Include=\"xunit.runner.visualstudio\" Version=\"2.8.2\" />\n+    <PackageVersion Include=\"xunit.runner.visualstudio\" Version=\"3.0.2\" />\n+    <PackageVersion Include=\"xunit.v3\" Version=\"3.0.1\" />\n     <PackageVersion Include=\"xunit\" Version=\"2.9.0\" />" },
        { filename: "tests/NuGet.Services.Status.Tests/NuGet.Services.Status.Tests.csproj", patch: "@@ -1,12 +1,15 @@\n-    <TargetFramework>net472</TargetFramework>\n+    <TargetFrameworks>net472;net10.0</TargetFrameworks>\n+    <PackageReference Include=\"Microsoft.NET.Test.Sdk\" />\n-    <PackageReference Include=\"xunit\" />\n+    <PackageReference Include=\"xunit.v3\" />" },
    ];
    const changes = packageChanges(files);
    assert.deepEqual(changes.packages.map((c) => [c.id, c.from, c.to, c.added, c.removed]), [
        ["Microsoft.NET.Test.Sdk", null, null, true, false],
        ["xunit", null, null, false, true],
        ["xunit.runner.visualstudio", "2.8.2", "3.0.2", false, false],
        ["xunit.v3", null, "3.0.1", true, false],
    ]);
    assert.deepEqual(changes.framework, { from: "net472", to: "net472;net10.0" });
    const deprecation = { deprecated: true, reasons: ["Legacy"], alternate: "xunit.v3" };
    assert.deepEqual(deliveryOf(rec, changes, deprecation), {
        kind: "package", tool: "xunit 2.9.3", delivered: "xunit.v3 3.0.1", matches: false, note: null,
        reason: "per nuget.org deprecation metadata: xunit 2.9.3 is deprecated (Legacy); alternate xunit.v3",
    });
    const unexplained = deliveryOf(rec, changes, null);
    assert.equal(unexplained.matches, false, "still shown as a divergence without metadata");
    assert.equal(unexplained.reason, null, "no reason is invented");
    const newtonsoft = { location: { snippet: "Remove Newtonsoft.Json, and replace with new package Newtonsoft.Json 13.0.4", properties: { PackageId: "Newtonsoft.Json", PackageVersion: "13.0.3", PackageNewVersion: "13.0.4" } } };
    const bump = packageChanges([{ filename: "Directory.Packages.props", patch: "-    <PackageVersion Include=\"Newtonsoft.Json\" Version=\"13.0.3\" />\n+    <PackageVersion Include=\"Newtonsoft.Json\" Version=\"13.0.4\" />" }]);
    assert.equal(deliveryOf(toolRecommendation(newtonsoft), bump, null).matches, true);
    const tfm = deliveryOf({ kind: "framework", from: "net472", to: "net10.0" }, changes, null);
    assert.deepEqual([tfm.matches, tfm.note], [true, "also keeps net472"]);
    const list = deliveryOf({ kind: "framework", from: "net472;netstandard2.0", to: "net472;netstandard2.0;net10.0" }, { packages: [], framework: { from: "net472;netstandard2.0", to: "net472;netstandard2.0;net10.0" } }, null);
    assert.deepEqual([list.matches, list.note], [true, null], "a recommended framework list matches as a set");
    assert.equal(deliveryOf({ kind: "framework", from: "net472", to: "net10.0" }, { packages: [], framework: { from: "net472", to: "net8.0" } }, null).matches, false);
});

test("fixture: the assessment run publishes the committed report, so the station shows when the analysis ran", () => {
    const state = fixtureState();
    assert.equal(state.runs[202].publishesReport, undefined, "compact runs stay small");
    const station = state.stations.find((s) => s.id === "assessment");
    assert.equal(station.statusText, "Published upgrade-agent report");
    assert.equal(station.analyzedAt, fixture.raw.assessment.value.json.analysisStartTime);
    assert.equal(state.assessment.run.publishesReport, true);
    assert.equal(buildRunDetail(fixture.raw, 202, null).report.analysisStart, fixture.raw.assessment.value.json.analysisStartTime);
    const pr24 = state.items.items.find((i) => i.number === 21).evidence.find((r) => r.hop === "pr" && r.number === 24);
    assert.deepEqual([pr24.delivery.tool, pr24.delivery.delivered, pr24.delivery.matches], ["net10.0", "net472;netstandard2.0;net10.0", true]);
});

test("Stack CI trigger runs are CI plumbing tied to an issue, never a worker lane", () => {
    const config = mergeConfig();
    assert.equal(stackCiIssueFromTitle("AW Stack CI trigger (AW Worker #42)"), 42);
    assert.equal(stackCiIssueFromTitle("AW Stack CI trigger (#7)"), 7);
    assert.equal(stackCiIssueFromTitle("AW Demo: Stack CI trigger"), null);
    assert.equal(kindOf({ workflowName: "AW Demo: Stack CI trigger", displayTitle: "AW Stack CI trigger (#7)" }, config), "stack-ci");
    const state = fixtureState();
    assert.equal(state.lanes.lanes.some((l) => l.runId === 210), false);
    const [stack] = state.stacks.stacks;
    assert.deepEqual([stack.ciTrigger.runId, stack.ciTrigger.failed], [210, false]);
    const failed = buildState({ ...fixture.raw, runs: { ...fixture.raw.runs, value: fixture.raw.runs.value.map((r) => r.databaseId === 210 ? { ...r, conclusion: "failure" } : r) } });
    assert.ok(failed.narrative.attention.some((a) => a.open === "run:210" && /Stack CI trigger for #21 failed/.test(a.text)));
});

test("parseMarker reads a valid v1 marker with a stack", () => {
    const body = 'Intro\n<!-- aw-factory {"v":1,"cycle":"c7","finding":"Project.0002@src/Status","issue":21,"stack":{"root":"main","position":2,"of":2,"base":"modernize/c7-i21-p1"}} -->\nFixes #21';
    assert.deepEqual(parseMarker(body), {
        v: 1, cycle: "c7", finding: "Project.0002@src/Status", findings: null, issue: 21,
        stack: { root: "main", position: 2, of: 2, base: "modernize/c7-i21-p1" },
    });
    const grouped = parseMarker('<!-- aw-factory {"v":1,"finding":"a@x","findings":["a@x","b@y"]} -->');
    assert.deepEqual(grouped.findings, ["a@x", "b@y"]);
    assert.equal(parseMarker('<!-- aw-factory {"v":1,"findings":["a@x",3]} -->').findings, null, "malformed findings are ignored");
});

test("parseMarker distinguishes absent, malformed, wrong version and impossible stacks", () => {
    assert.equal(parseMarker("Finding: NuGet.0002@src/Status"), null);
    assert.equal(parseMarker(null), null);
    assert.deepEqual(parseMarker("<!-- aw-factory {v:1} -->"), { invalid: true, reason: "marker is not valid JSON" });
    assert.equal(parseMarker('<!-- aw-factory {"v":2} -->').invalid, true);
    assert.match(parseMarker('<!-- aw-factory {"cycle":"c1"} -->').reason, /version missing/);
    assert.match(parseMarker('<!-- aw-factory {"v":1,"stack":{"position":3,"of":2}} -->').reason, /exceeds/);
});

test("parseMarker ignores marker examples in backticks and fenced code", () => {
    const example = '<!-- aw-factory {"v":1,"cycle":"c8","issue":21} -->';
    assert.equal(parseMarker("Parses `<!-- aw-factory {...} -->` markers"), null);
    assert.equal(parseMarker(`Example:\n\`\`\`html\n${example}\n\`\`\`\nDone`), null);
    assert.equal(parseMarker(`~~~\n${example}\n~~~`), null);
    assert.equal(parseMarker(`\`\`\`\nunclosed fence\n${example}`), null, "an unclosed fence runs to the end");
    assert.equal(parseMarker(`\`\`\`\ncode\n\`\`\`\n${example}`).issue, 21, "a real marker after a closed fence still counts");
});

test("factory PRs need workflow-token or demo-label provenance and a branch under the factory prefix", () => {
    const pr = (headRefName, login, labels = [], body = "") => ({ headRefName, author: { login }, labels: labels.map((name) => ({ name })), body });
    const markerExample = 'Docs for the contract:\n<!-- aw-factory {"v":1,"cycle":"c12","issue":50} -->\nand `<!-- aw-factory {...} -->`';
    assert.equal(isFactoryPr(pr("modernize/c12-i50-p2", "app/github-actions")), true);
    assert.equal(isFactoryPr(pr("modernize/c12-i50-p1", "github-actions[bot]")), true);
    assert.equal(isFactoryPr(pr("modernize/c12-i50-p1", "factory-app", ["aw-demo"])), true, "another bot, labeled");
    assert.equal(isFactoryPr(pr("wave/c3-i7-p1", "app/github-actions"), mergeConfig({ branchPrefix: "wave/" })), true, "configured prefix");
    // Pre-contract factory PRs (live #15: opened by the workflow token, later archived by reset).
    assert.equal(isFactoryPr(pr("modernize/status-tests-net10-a8d98408a03a455b", "app/github-actions", ["aw-demo-archived"])), true, "pre-contract branch, workflow token");
    assert.equal(isFactoryPr(pr("modernize/status-tests-net10-a8d98408", "factory-app", ["aw-demo"])), true, "pre-contract branch, labeled");
    // Branch names and markers are not provenance.
    assert.equal(isFactoryPr(pr("spboyer-factory-canvas-v2", "spboyer", [], markerExample)), false, "a maintainer PR documenting the marker");
    assert.equal(isFactoryPr(pr("modernize/c12-i50-p1", "spboyer", [], markerExample)), false, "a contract branch alone is not enough");
    assert.equal(isFactoryPr(pr("modernize/status-tests-net10-a8d98408", "spboyer", [], markerExample)), false, "a prefixed branch alone is not enough");
    assert.equal(isFactoryPr(pr("docs/readme", "app/github-actions")), false, "another workflow's PR outside the factory prefix");
    assert.equal(isFactoryPr(pr("docs/readme", "spboyer", ["aw-demo"], markerExample)), false, "a labeled maintainer PR outside the factory prefix");
});

test("a pre-contract factory PR renders as legacy, no marker; a maintainer PR quoting a marker does not render", () => {
    const now = "2026-01-05T00:30:00Z";
    const ok = (value) => ({ ok: true, at: now, value });
    const base = { title: "x", state: "OPEN", isDraft: false, baseRefName: "main", additions: 30, deletions: 4, createdAt: "2026-01-05T00:10:00Z", updatedAt: now, mergedAt: null, closedAt: null, statusCheckRollup: [] };
    // Shaped like live PR #15 (pre-contract) and PR #16 (maintainer, real marker line in the body).
    const legacy = { ...base, number: 15, url: "p/15", headRefName: "modernize/status-tests-net10-a8d98408a03a455b", author: { login: "app/github-actions" },
        body: "Retargets the tests.\n\nFixes #11", labels: [], closingIssuesReferences: [{ number: 11 }] };
    const maintainer = { ...base, number: 16, url: "p/16", headRefName: "spboyer-nuget-gallery-aw-demo", author: { login: "spboyer" },
        body: 'Adds the cycle marker:\n<!-- aw-factory {"v":1,"cycle":"c1","issue":11} -->\nCloses #14', labels: [], closingIssuesReferences: [{ number: 14 }] };
    const issue = { number: 11, title: "[modernize] Retarget Status.Tests", url: "u/11", state: "OPEN", body: "Finding: Project.0002@tests/Status.Tests", labels: [{ name: "aw-demo" }], createdAt: "2026-01-05T00:00:00Z" };
    const state = buildState({ repo: "o/r", fetchedAt: now, jobs: {}, annotations: {}, runs: ok([]), issues: ok([issue]), prs: ok([legacy, maintainer]) });

    const cards = state.stacks.stacks.flatMap((s) => s.prs);
    assert.deepEqual(cards.map((p) => p.number), [15], "only the factory PR gets a card");
    assert.deepEqual(cards[0].markerStatus, { state: "legacy", text: "Legacy, no marker" });
    assert.deepEqual([cards[0].legacy, cards[0].issue, cards[0].issueVia, cards[0].part], [true, 11, "closing reference", null]);
    assert.deepEqual([state.signals.throughput.prs, state.signals.throughput.merged], [1, 0]);
    const item = state.items.items.find((i) => i.number === 11);
    assert.deepEqual(item.prs.map((p) => p.number), [15]);
    assert.ok(item.provenance.some((hop) => hop.kind === "pr" && hop.prNumber === 15 && hop.via === "closing reference"));
    assert.ok(!item.provenance.some((hop) => hop.prNumber === 16));
});

test("a merged maintainer PR that documents the marker adds no cards or KPIs", () => {
    const state = fixtureState();
    assert.deepEqual([state.signals.throughput.prs, state.signals.throughput.merged], [2, 0]);
    assert.equal(state.signals.aicPerMergedPr, null);
    assert.ok(!state.stacks.stacks.some((s) => s.prs.some((p) => p.number === 9)));
});

test("finding keys from the assessment match the legacy Finding line", () => {
    assert.equal(findingKey("Project.0002", "tests\\Status.Tests\\Status.Tests.csproj"), "Project.0002@tests/Status.Tests");
    assert.equal(findingKey("NuGet.0002", "src/Status/Status.csproj"), "NuGet.0002@src/Status");
    assert.equal(legacyFindingKey("Some text\nFinding: NuGet.0005@tests/Status.Tests\nSource: x"), "NuGet.0005@tests/Status.Tests");
    assert.equal(legacyFindingKey("no finding here"), null);
    assert.deepEqual(findingLines("## Parts\nFinding: a@src/Lib\nFinding: b@tests/Lib.Tests\nFinding: a@src/Lib"), ["a@src/Lib", "b@tests/Lib.Tests"], "one key per part, in order");
});

test("a missing marker is pending while its run is active, unstamped after it, and legacy without a cycle label", () => {
    assert.equal(markerStatus(parseMarker('<!-- aw-factory {"v":1,"cycle":"c9"} -->'), "c9", true).state, "ok");
    assert.equal(markerStatus(parseMarker("<!-- aw-factory {v:1} -->"), "c9", false).state, "invalid");
    assert.equal(markerStatus(null, "c9", true).state, "pending");
    assert.equal(markerStatus(null, "c9", false).state, "unstamped");
    assert.equal(markerStatus(null, null, true).state, "legacy");

    const now = "2026-01-05T00:10:00Z";
    const ok = (value) => ({ ok: true, at: now, value });
    const intake = { databaseId: 50, number: 50, workflowName: "AW Demo: Intake", displayTitle: "AW Intake (c9)", status: "in_progress", conclusion: null, createdAt: "2026-01-05T00:00:00Z", updatedAt: now };
    const issue = (number, labels) => ({ number, title: "x", url: `u/${number}`, state: "OPEN", body: "Finding: a@src/Lib", labels: labels.map((name) => ({ name })), createdAt: "2026-01-05T00:05:00Z" });
    const raw = { repo: "o/r", fetchedAt: now, prs: ok([]), jobs: {}, annotations: {}, issues: ok([issue(1, ["aw-demo", "aw-cycle:c9"]), issue(2, ["aw-demo"])]) };
    const running = buildState({ ...raw, runs: ok([intake]) }).items;
    assert.deepEqual(running.items.map((i) => [i.number, i.markerStatus.state, i.findingVia]), [[1, "pending", "Finding line"], [2, "legacy", "legacy Finding line"]]);
    assert.equal(running.pendingCount, 1);
    assert.equal(running.legacyCount, 1);
    const finished = buildState({ ...raw, runs: ok([{ ...intake, status: "completed", conclusion: "success" }]) }).items;
    assert.equal(finished.items[0].markerStatus.state, "unstamped");
});

test("cycle labels, branches and worker titles map work to items", () => {
    assert.equal(cycleFromLabels([{ name: "aw-demo" }, { name: "aw-cycle:c7" }]), "c7");
    assert.equal(cycleFromLabels(["cycle:2026-12-17"]), "2026-12-17");
    assert.equal(cycleFromLabels([{ name: "aw-cycle:" }]), null);
    assert.deepEqual(branchInfo("modernize/c7-i21-p2"), { cycle: "c7", issue: 21, part: 2 });
    assert.equal(branchInfo("feature/x"), null);
    assert.equal(workerIssueFromTitle("AW Worker #23"), 23);
    assert.equal(workerIssueFromTitle("AW Demo: Worker"), null);
    assert.equal(kindOf({ workflowName: "something else", displayTitle: "AW Worker #4" }), "worker");
    assert.equal(kindOf({ workflowName: "AW Demo: Worker", displayTitle: "AW Demo: Worker" }), "worker");
    assert.equal(kindOf({ workflowName: "PR size" }), "size");
    assert.equal(kindOf({ workflowName: "Unrelated" }), null);
});

test("mergeConfig accepts only well-formed overrides", () => {
    const fromFile = configFromFile({ lineBudget: 300, wipLimit: 2, canvas: { wipLimit: 4 } });
    assert.deepEqual([fromFile.lineBudget, fromFile.wipLimit], [300, 4], "top-level keys are shared with the PR size check; canvas overrides them");
    assert.equal(configFromFile(null).lineBudget, 400);
    const config = mergeConfig({ wipLimit: 5, lineBudget: -1, branchPrefix: "", workflows: { ci: "Build" }, labels: { demo: "factory" } });
    assert.equal(config.wipLimit, 5);
    assert.equal(config.lineBudget, 400);
    assert.equal(config.branchPrefix, "modernize/");
    assert.deepEqual(config.workflows.ci, ["Build"]);
    assert.equal(config.labels.demo, "factory");
    assert.equal(config.labels.queued, "aw:queued");
});

test("deriveCycles starts a cycle only at applied, successful resets, named c<run number>", () => {
    const run = (id, title, createdAt, conclusion = "success") => ({ databaseId: id, number: id, workflowName: "AW Demo: Reset", displayTitle: title, status: "completed", conclusion, createdAt });
    const cycles = deriveCycles([
        run(1, "AW Demo: Reset", "2026-01-01T00:00:00Z"),
        run(2, "AW Demo: Reset (dry run)", "2026-01-02T00:00:00Z"),
        run(3, "AW Demo: Reset", "2026-01-03T00:00:00Z", "failure"),
        run(4, "AW Demo: Reset (apply + restart)", "2026-01-04T00:00:00Z"),
    ]);
    assert.deepEqual(cycles.map((c) => c.start), [null, "2026-01-01T00:00:00Z", "2026-01-04T00:00:00Z"]);
    assert.deepEqual(cycles.map((c) => c.id), [null, "c1", "c4"]);
});

test("the cycle id falls back to the reset run number when no item carries one", () => {
    const now = "2026-01-05T00:00:00Z";
    const ok = (value) => ({ ok: true, at: now, value });
    const state = buildState({
        repo: "o/r", fetchedAt: now, issues: ok([]), prs: ok([]), jobs: {}, annotations: {},
        runs: ok([{ databaseId: 9, number: 12, workflowName: "AW Demo: Reset", displayTitle: "AW Demo: Reset (apply)", status: "completed", conclusion: "success", createdAt: "2026-01-04T00:00:00Z", updatedAt: "2026-01-04T00:01:00Z" }]),
    });
    assert.equal(state.cycle.id, "c12");
    assert.equal(state.items.panel.status, "empty");
});

test("stacks order by marker position, or by following base branches", () => {
    const pr = (number, head, base, body = "") => shapePr({ number, title: "", body, headRefName: head, baseRefName: base, state: "OPEN", additions: 1, deletions: 1, labels: [{ name: "aw-demo" }], closingIssuesReferences: [{ number: 5 }], statusCheckRollup: [] });
    const chained = buildStacks([pr(12, "feat-b", "feat-a"), pr(11, "feat-a", "main"), pr(13, "feat-c", "feat-b")]);
    assert.equal(chained.length, 1);
    assert.deepEqual(chained[0].prs.map((p) => p.number), [11, 12, 13]);
    assert.equal(chained[0].root, "main");
    assert.equal(chained[0].stacked, true);

    const m = (position) => `<!-- aw-factory {"v":1,"issue":7,"stack":{"root":"main","position":${position},"of":3}} -->`;
    const marked = buildStacks([pr(30, "x", "y", m(2)), pr(31, "z", "main", m(1))]);
    assert.deepEqual(marked[0].prs.map((p) => p.number), [31, 30]);
    assert.equal(marked[0].of, 3);
    assert.equal(marked[0].complete, false, "two of three declared parts exist");

    // The branch's -p<k> suffix wins over a marker that disagrees, and parts known from
    // the issue's findings count toward the stack before every part has a PR.
    const byBranch = buildStacks([pr(41, "modernize/c9-i5-p1", "main", m(2)), pr(42, "modernize/c9-i5-p2", "modernize/c9-i5-p1", m(1))], new Map([[5, 3]]));
    assert.deepEqual(byBranch[0].prs.map((p) => [p.number, p.position]), [[41, 1], [42, 2]]);
    assert.deepEqual([byBranch[0].of, byBranch[0].complete], [3, false]);
});

test("worker outcomes say what a finished run applied, including duplicate-guard no-ops", () => {
    const run = { status: "completed", conclusion: "success", createdAt: "2026-01-05T00:10:00Z" };
    const earlier = [{ number: 31, createdAt: "2026-01-05T00:05:00Z" }];
    assert.deepEqual(workerOutcome({ ...run, safeOutputs: [{ type: "create_pull_request", status: "success", number: 31, url: "https://github.com/o/r/pull/31" }] }), { state: "success", text: "Opened PR #31" });
    assert.equal(workerOutcome({ ...run, safeOutputs: [{ type: "noop", status: "success" }] }, earlier).text, "No-op: nothing to do; PR #31 was already open");
    assert.equal(workerOutcome({ ...run, safeOutputs: [] }, earlier).text, "No safe outputs; PR #31 was already open");
    assert.deepEqual(workerOutcome({ ...run, safeOutputs: [{ type: "add_labels", number: 34 }, { type: "add_comment", number: 34 }, { type: "remove_labels", number: 34 }] }), { state: "warning", text: "No PR; relabeled and commented on #34" });
    assert.equal(workerOutcome({ ...run, safeOutputs: [{ type: "create_pull_request", status: "success", fallback: true, url: "https://github.com/o/r/issues/9" }] }).state, "warning");
    assert.equal(workerOutcome({ ...run, safeOutputs: null }), null, "unknown until gh aw logs collects the run");
    assert.equal(workerOutcome({ ...run, status: "in_progress", safeOutputs: [] }), null);
});

test("prChecks separates CI from the size check and reads status contexts", () => {
    const checks = prChecks({
        statusCheckRollup: [
            { __typename: "CheckRun", name: "Build and test Status", workflowName: "Status library CI", status: "COMPLETED", conclusion: "FAILURE" },
            { __typename: "CheckRun", name: "PR size", workflowName: "PR size", status: "IN_PROGRESS", conclusion: "" },
            { __typename: "CheckRun", name: "lint", workflowName: "Other", status: "COMPLETED", conclusion: "SUCCESS" },
            { __typename: "StatusContext", context: "legacy-status", state: "PENDING" },
        ],
    });
    assert.equal(checks.ci.state, "failed");
    assert.equal(checks.ci.checks.length, 1, "checks from other workflows are not CI for the canvas");
    assert.equal(checks.size.state, "running");
    assert.deepEqual(prChecks({ statusCheckRollup: [] }).ci, { state: "none", checks: [] });
    const approval = prChecks({ statusCheckRollup: [{ __typename: "CheckRun", name: "Build", workflowName: "Status library CI", status: "COMPLETED", conclusion: "ACTION_REQUIRED" }] });
    assert.equal(approval.ci.state, "approval", "awaiting workflow approval is not a failure");
});

test("a CI run awaiting approval raises no andon or error, and the size check is reported missing only when absent", () => {
    const now = "2026-01-05T00:10:00Z";
    const ok = (value) => ({ ok: true, at: now, value });
    const ci = { databaseId: 70, number: 70, workflowName: "Status library CI", displayTitle: "x", status: "completed", conclusion: "action_required", createdAt: "2026-01-05T00:01:00Z", updatedAt: "2026-01-05T00:01:00Z", headBranch: "modernize/c9-i1-p1" };
    const raw = { repo: "o/r", fetchedAt: now, issues: ok([]), prs: ok([]), jobs: { 70: { ok: true, value: [] }, 71: { ok: true, value: [] } }, annotations: {}, runs: ok([ci, { ...ci, databaseId: 71, number: 71, conclusion: "failure" }]) };
    const state = buildState({ ...raw, workflowNames: ["Status library CI"] });
    assert.equal(state.signals.errors.count, 0, "CI health comes from PR checks, not from CI runs that never ran");
    assert.equal(state.runs[70]?.andon ?? null, null);
    assert.equal(state.config.sizeCheckFound, false);
    assert.equal(buildState({ ...raw, workflowNames: ["Status library CI", "PR size"] }).config.sizeCheckFound, true);
    assert.equal(buildState(raw).config.sizeCheckFound, null, "unknown when the workflow list was not read");
});

test("PR size is advisory, closed PRs end in their own stage, and a cancelled reset needs attention", () => {
    const now = "2026-01-05T00:30:00Z";
    const ok = (value) => ({ ok: true, at: now, value });
    const check = (name, workflowName, conclusion) => ({ __typename: "CheckRun", name, workflowName, status: "COMPLETED", conclusion, startedAt: "2026-01-05T00:12:00Z", completedAt: "2026-01-05T00:14:00Z", detailsUrl: `https://x/${name}` });
    const issue = (number) => ({ number, title: "x", url: `u/${number}`, state: "OPEN", body: "Finding: a@src/Lib", labels: [{ name: "aw-demo" }, { name: "aw-cycle:c9" }, { name: "aw:pr-opened" }], createdAt: "2026-01-05T00:05:00Z" });
    const pr = (number, issueNumber, state, additions, sizeConclusion) => ({
        number, title: "x", body: "", url: `p/${number}`, state, isDraft: false, headRefName: `modernize/c9-i${issueNumber}-p1`, baseRefName: "main",
        additions, deletions: 0, createdAt: "2026-01-05T00:10:00Z", labels: [{ name: "aw-demo" }, { name: "aw-cycle:c9" }], closingIssuesReferences: [],
        statusCheckRollup: [check("Build", "Status library CI", "SUCCESS"), check("PR size", "PR size", sizeConclusion)],
    });
    const reset = { databaseId: 80, number: 80, workflowName: "AW Demo: Reset", displayTitle: "AW Demo: Reset (apply + restart)", status: "completed", conclusion: "cancelled", createdAt: "2026-01-05T00:20:00Z", updatedAt: "2026-01-05T00:21:00Z" };
    // A later dry run must not hide the interrupted reset.
    const dryRun = { ...reset, databaseId: 81, number: 81, displayTitle: "AW Demo: Reset (dry run)", conclusion: "success", createdAt: "2026-01-05T00:25:00Z", updatedAt: "2026-01-05T00:26:00Z" };
    const state = buildState({
        repo: "o/r", fetchedAt: now, jobs: { 80: { ok: true, value: [] }, 81: { ok: true, value: [] } }, annotations: {}, runs: ok([dryRun, reset]),
        issues: ok([issue(1), issue(2)]), prs: ok([pr(11, 1, "OPEN", 512, "FAILURE"), pr(12, 2, "CLOSED", 3, "SUCCESS")]),
    });
    const byNumber = Object.fromEntries(state.items.items.map((i) => [i.number, i]));
    assert.equal(byNumber[1].stage, "review", "an over-budget PR with green CI still goes to review");
    assert.equal(byNumber[2].stage, "pr-closed");
    assert.equal(state.signals.errors.count, 0);
    const stations = Object.fromEntries(state.stations.map((s) => [s.id, s]));
    assert.notEqual(stations.ci.status, "stopped");
    assert.match(stations.pr.andons[0].text, /PR #11 changes 512 lines/);
    assert.match(stations.pr.andons[0].source, /advisory/);
    const attention = state.narrative.attention.map((a) => a.text);
    assert.ok(attention.includes("#11 over the 400-line budget (advisory)"));
    assert.ok(attention.some((t) => /^Reset run 80 was cancelled/.test(t)));
    assert.equal(state.overall, "blocked", "needs-attention entries outrank delivered");
});

// A worker issue with an optional PR, for ledger, overall-state and wave tests.
function cycleWith({ runs, prs = [], labels = ["aw:pr-opened"], now = "2026-01-05T01:00:00Z" }) {
    const ok = (value) => ({ ok: true, at: now, value });
    const jobs = Object.fromEntries(runs.map((r) => [r.databaseId, { ok: true, value: [] }]));
    const annotations = Object.fromEntries(runs.filter((r) => r.conclusion === "failure").map((r) => [r.databaseId, [{ message: "Validation failed", level: "failure" }]]));
    return buildState({
        repo: "o/r", fetchedAt: now, jobs, annotations, runs: ok(runs), prs: ok(prs),
        issues: ok([{ number: 34, title: "x", url: "u/34", state: "OPEN", body: "Finding: a@src/Lib", labels: [{ name: "aw-demo" }, { name: "aw-cycle:c7" }, ...labels.map((name) => ({ name }))], createdAt: "2026-01-05T00:00:30Z" }]),
    });
}
const workerRun = (id, issue, startMin, endMin, conclusion) => ({
    databaseId: id, number: id, workflowName: "AW Demo: Worker", displayTitle: `AW Worker #${issue}`, url: `r/${id}`,
    status: endMin == null ? "in_progress" : "completed", conclusion: endMin == null ? null : conclusion,
    createdAt: `2026-01-05T00:${String(startMin).padStart(2, "0")}:00Z`, updatedAt: `2026-01-05T00:${String(endMin ?? startMin).padStart(2, "0")}:00Z`,
});
const factoryPr = (number, issue, state, minute, ci = "SUCCESS") => ({
    number, title: "x", body: `Fixes #${issue}`, url: `p/${number}`, state, isDraft: false, headRefName: `modernize/c7-i${issue}-p1`, baseRefName: "main",
    additions: 10, deletions: 3, createdAt: `2026-01-05T00:${String(minute).padStart(2, "0")}:00Z`, mergedAt: state === "MERGED" ? "2026-01-05T00:59:00Z" : null,
    labels: [{ name: "aw-demo" }, { name: "aw-cycle:c7" }], closingIssuesReferences: [{ number: issue }],
    statusCheckRollup: ci ? [{ __typename: "CheckRun", name: "Build", workflowName: "Status library CI", status: ci === "RUNNING" ? "IN_PROGRESS" : "COMPLETED", conclusion: ci === "RUNNING" ? null : ci, startedAt: "2026-01-05T00:50:00Z", detailsUrl: "c" }] : [],
});

test("a failure that a later run fixed is resolved, not open: errors and needs-attention agree", () => {
    const state = cycleWith({ runs: [workerRun(3, 34, 40, 45, "success"), workerRun(2, 34, 20, 25, "success"), workerRun(1, 34, 5, 10, "failure")], prs: [factoryPr(39, 34, "OPEN", 45)] });
    const errors = state.signals.errors;
    assert.deepEqual([errors.count, errors.failedRuns, errors.openFailedRuns], [0, 1, 0]);
    assert.deepEqual(errors.resolved.map((r) => [r.runId, r.label, r.by.open]), [[1, "#34 → PR #39", "pr:39"]]);
    assert.deepEqual(state.narrative.attention, []);
    assert.deepEqual(state.narrative.resolved, [{ text: "#34 → PR #39", open: "pr:39" }]);
    assert.equal(state.overall, "awaiting-review");

    const retrying = cycleWith({ runs: [workerRun(2, 34, 20, null), workerRun(1, 34, 5, 10, "failure")], labels: ["aw:queued"] });
    assert.deepEqual([retrying.signals.errors.count, retrying.signals.errors.retrying], [1, 1]);
    assert.deepEqual(retrying.narrative.attention, [], "the running retry is shown under Now, not as a failure");

    const open = cycleWith({ runs: [workerRun(1, 34, 5, 10, "failure")], labels: ["aw:queued"] });
    assert.deepEqual(open.narrative.attention.map((a) => a.text), ["Worker run 1 for #34 failed"]);
    assert.equal(open.overall, "blocked");
});

test("the overall state never claims delivery while work is open", () => {
    const run = [workerRun(1, 34, 5, 10, "success")];
    assert.equal(cycleWith({ runs: run, prs: [factoryPr(39, 34, "OPEN", 10, "RUNNING")] }).overall, "awaiting-ci");
    assert.equal(cycleWith({ runs: run, prs: [factoryPr(39, 34, "OPEN", 10)] }).overall, "awaiting-review");
    const merged = cycleWith({ runs: run, prs: [factoryPr(39, 34, "MERGED", 10)] });
    assert.deepEqual([merged.overall, merged.overallNote], ["delivered", "1 merged, nothing open"]);
    assert.equal(cycleWith({ runs: run, prs: [factoryPr(39, 34, "MERGED", 10), factoryPr(40, 34, "OPEN", 12)] }).overall, "awaiting-review");
    assert.equal(cycleWith({ runs: run, prs: [factoryPr(39, 34, "CLOSED", 10)] }).overall, "idle");
    assert.equal(cycleWith({ runs: [workerRun(1, 34, 5, null)] }).overall, "working");
});

test("dispatchWaves groups runs by dispatching intake, else by start time, and defaults to the parallel wave", () => {
    const runs = [
        { id: 1, createdAt: "2026-01-05T00:10:00Z", endedAt: "2026-01-05T00:14:00Z", status: "completed", dispatchedBy: 9 },
        { id: 2, createdAt: "2026-01-05T00:10:06Z", endedAt: "2026-01-05T00:35:00Z", status: "completed", dispatchedBy: 9 },
        { id: 3, createdAt: "2026-01-05T00:16:00Z", endedAt: "2026-01-05T00:17:00Z", status: "completed", dispatchedBy: 9 },
        { id: 4, createdAt: "2026-01-05T00:30:00Z", endedAt: "2026-01-05T00:44:00Z", status: "completed", dispatchedBy: null },
    ];
    const { waves, defaultWave } = dispatchWaves(runs, "2026-01-05T01:00:00Z");
    assert.deepEqual(waves.map((w) => w.runIds), [[1, 2, 3], [4]], "same intake joins after a gap; a manual rerun overlapping run 2 does not");
    assert.deepEqual([waves[0].start, waves[0].end], ["2026-01-05T00:10:00Z", "2026-01-05T00:35:00.000Z"]);
    assert.equal(defaultWave, 0, "the latest parallel wave, not the later single rerun");
    const unknown = dispatchWaves(runs.map((r) => ({ ...r, dispatchedBy: null })), "2026-01-05T01:00:00Z");
    assert.deepEqual(unknown.waves.map((w) => w.runIds), [[1, 2], [3], [4]], "without lineage, start times within 2 minutes");
    const live = dispatchWaves([...runs, { id: 5, createdAt: "2026-01-05T00:50:00Z", endedAt: null, status: "in_progress" }], "2026-01-05T01:00:00Z");
    assert.equal(live.defaultWave, 2, "a running wave wins");
    assert.equal(live.waves[2].end, null);
    assert.deepEqual(dispatchWaves([], "2026-01-05T01:00:00Z"), { waves: [], defaultWave: null });
});

test("usageOf shows no tokens, not zero, when the agent never ran", () => {
    const run = { kind: "worker", status: "completed", conclusion: "failure" };
    const skipped = usageOf(run, null, [{ name: "activation", conclusion: "failure" }, { name: "agent", conclusion: "skipped" }], "ok");
    assert.equal(skipped.state, "no-agent");
    assert.equal("aic" in skipped, false);
    const noRecordTokens = usageOf(run, { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, aic: null, failureKind: "activation_failed" }, null, "ok");
    assert.equal(noRecordTokens.state, "no-agent");
    assert.equal(usageOf({ ...run, status: "in_progress" }, null, null, "ok").state, "running");
    assert.equal(usageOf(run, null, null, "ok").state, "pending");
    assert.equal(usageOf(run, null, null, "unavailable").state, "unavailable");
    assert.equal(usageOf({ kind: "ci", status: "completed" }, null, null, "ok"), null);
});

test("rollupUsage totals measured runs by stage, model and item, counting the rest separately", () => {
    const measured = (id, kind, issue, aic, model) => ({
        id, kind, issue,
        usage: { state: "measured", aic, model, tokens: { input: 10, output: 5, cacheRead: 100, cacheWrite: 1 }, byModel: [] },
    });
    const roll = rollupUsage([
        measured(1, "intake", null, 2, "haiku"),
        measured(2, "worker", 21, 40, "sonnet"),
        measured(3, "worker", 21, 10, "sonnet"),
        { id: 4, kind: "worker", issue: 22, usage: { state: "running" } },
        { id: 5, kind: "intake", issue: null, usage: { state: "no-agent" } },
    ]);
    assert.equal(roll.total.aic, 52);
    assert.equal(roll.total.measured, 3);
    assert.equal(roll.total.pending, 1);
    assert.equal(roll.total.noAgent, 1);
    assert.equal(roll.total.tokens, 3 * 116);
    assert.deepEqual(roll.byStage.map((r) => [r.key, r.aic]), [["intake", 2], ["worker", 50]]);
    assert.deepEqual(roll.byModel.map((r) => [r.key, r.aic, r.runs]), [["sonnet", 50, 2], ["haiku", 2, 1]]);
    assert.deepEqual(roll.byItem.map((r) => r.key), ["#21", "#22", "shared"]);
});

test("panelState reports ok, empty, partial and unavailable with the oldest collection time", () => {
    const ok = (at) => ({ ok: true, at });
    const bad = { ok: false, at: "2026-01-01T00:00:00Z", error: "gh failed" };
    assert.deepEqual(panelState([ok("2026-01-02T00:00:00Z"), ok("2026-01-01T00:00:00Z")], 3), { status: "ok", at: "2026-01-01T00:00:00Z", notes: [] });
    assert.equal(panelState([ok("2026-01-01T00:00:00Z")], 0).status, "empty");
    assert.deepEqual(panelState([ok("2026-01-01T00:00:00Z"), bad], 3).notes, ["gh failed"]);
    assert.equal(panelState([ok("2026-01-01T00:00:00Z"), bad], 3).status, "partial");
    assert.equal(panelState([ok("2026-01-01T00:00:00Z")], 3, ["1 of 4 runs not yet measured"]).status, "partial");
    assert.equal(panelState([bad], 3).status, "unavailable");
});

test("slimLogsRecord keeps counts and drops prompts; lineage reads episode hops and edges", () => {
    const slim = slimLogsRecord({
        run_id: 42, workflow_name: "AW Demo: Worker", model: "claude-sonnet-5.5", requested_model: "auto", model_effort: "high",
        aic: 12.5, aic_coverage: "available", prompt: "SECRET PROMPT", agent_output: "raw transcript",
        token_usage_summary: { total_input_tokens: 10, total_output_tokens: 20, total_cache_read_tokens: 30, total_cache_write_tokens: 4, total_requests: 3, by_model: { "claude-sonnet-5.5": { input_tokens: 10, output_tokens: 20, requests: 3, aic: 12.5 } } },
        safe_outputs: [{ type: "create_pull_request", status: "success", url: "https://github.com/o/r/issues/8", number: 8, metadata: { fallback_used: true } }],
    });
    assert.equal(slim.runId, 42);
    assert.deepEqual(slim.tokens, { input: 10, output: 20, cacheRead: 30, cacheWrite: 4, requests: 3 });
    assert.equal(slim.byModel[0].aic, 12.5);
    assert.equal(slim.safeOutputs[0].fallback, true);
    assert.equal(JSON.stringify(slim).includes("SECRET PROMPT"), false);
    assert.equal(JSON.stringify(slim).includes("raw transcript"), false);

    assert.deepEqual(lineageFromLogs({
        episodes: [{ explanation: { hops: [{ run_id: 205, caller_run_id: 203 }, { run_id: 203 }] } }],
        edges: [{ source_run_id: 203, target_run_id: 206 }],
    }), { 205: 203, 206: 203 });
});

test("intakeOutcome treats a dedupe skip as a normal result", () => {
    const base = { status: "completed", conclusion: "success", safeOutputs: [], jobs: [{ name: "agent", conclusion: "skipped" }] };
    assert.deepEqual(intakeOutcome(base), { state: "skipped", text: "Skipped: every finding already has an issue" });
    assert.equal(intakeOutcome({ ...base, safeOutputs: [{ type: "create_issue", status: "success" }, { type: "dispatch_workflow", status: "success" }] }).text, "Created 1 issue, dispatched 1 worker run");
    assert.equal(intakeOutcome({ ...base, conclusion: "failure", jobs: [] }).state, "failed");
});

test("peakConcurrency counts overlapping runs and ignores runs that never started", () => {
    const peak = peakConcurrency([
        { startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:10:00Z" },
        { startedAt: "2026-01-01T00:05:00Z", endedAt: "2026-01-01T00:20:00Z" },
        { startedAt: "2026-01-01T00:10:00Z", endedAt: null },
        { startedAt: null },
    ], "2026-01-01T00:30:00Z");
    assert.deepEqual(peak, { peak: 2, at: "2026-01-01T00:05:00.000Z" });
});

test("fixture: parallel workers become side-by-side lanes with live step status", () => {
    const state = fixtureState();
    assert.equal(state.fixture, fixture.label);
    assert.equal(state.overall, "working");
    assert.deepEqual(state.lanes.lanes.map((l) => [l.runId, l.issue]), [[205, 22], [204, 21], [206, 23]]);
    assert.equal(state.lanes.busy, 1);
    assert.equal(state.lanes.peak.peak, 3);
    assert.equal(state.lanes.lanes[0].statusText, "Running: threat detection › Execute threat detection with AWF");
    assert.equal(state.signals.wip.busy, 1);
    const worker = state.stations.find((s) => s.id === "worker");
    assert.equal(worker.statusText, "3 runs this cycle");
    assert.deepEqual(worker.substeps.map((s) => [s.name, s.active, s.done, s.failed]), [["agent", 0, 2, 1], ["detection", 1, 1, 0], ["safe_outputs", 0, 1, 0]]);
});

test("fixture: the andon uses the specific annotation, not the generic exit-code line", () => {
    const state = fixtureState();
    const lane = state.lanes.lanes.find((l) => l.runId === 206);
    assert.match(lane.andon.text, /^Validation failed: dotnet test reported 3 failing tests/);
    assert.equal(lane.andon.source, "GitHub annotation");
    assert.equal(lane.andon.job, "agent");
    assert.equal(state.signals.errors.count, 1, "blocked #23 and its failed run are one incident");
    assert.equal(state.signals.errors.failedRuns, 1);
    assert.equal(state.signals.errors.blocked, 1);
});

test("fixture: items carry provenance, stages and legacy status", () => {
    const state = fixtureState();
    const byNumber = Object.fromEntries(state.items.items.map((i) => [i.number, i]));
    assert.deepEqual(Object.keys(byNumber).map(Number), [19, 21, 22, 23], "closed item from the earlier cycle stays out");
    assert.equal(state.items.legacyCount, 1);
    assert.equal(byNumber[19].legacy, true);
    assert.equal(byNumber[19].findingVia, "legacy Finding line");
    assert.deepEqual(Object.fromEntries(Object.values(byNumber).map((i) => [i.number, i.stage])), { 19: "queue", 21: "ci", 22: "worker", 23: "blocked" });
    assert.equal(state.signals.queueDepth, 1);
    assert.deepEqual(byNumber[21].provenance.map((p) => p.kind), ["finding", "intake", "issue", "worker", "pr", "ci", "pr", "ci"]);
    assert.equal(byNumber[21].provenance[0].status, "Mandatory");
    assert.equal(byNumber[21].intakeRun.via, "gh-aw safe outputs");
    assert.equal(byNumber[21].cycleId, "c8");
    assert.equal(state.cycle.id, "c8");
    const linked = state.assessment.data.findings.find((f) => f.key === "Project.0002@src/Status");
    assert.equal(linked.issue, 21);
});

test("fixture: the narrative says what runs now, what comes next and what needs attention", () => {
    const { narrative } = fixtureState();
    assert.deepEqual(narrative.now.map((n) => [n.text, n.open]), [
        ["1 worker running (#22)", "run:205"],
        ["1 issue queued (#19)", "station:queue"],
        ["CI running on #25", "pr:25"],
        ["#24 awaiting review", "pr:24"],
    ]);
    assert.equal(narrative.next, "Each worker opens its PR after threat detection passes");
    assert.deepEqual(narrative.attention, [{ text: "#23 blocked (aw:blocked)", open: "item:23" }], "the blocked issue's failed run is not listed twice");
});

// Fixture variants for the executive summary.
const withPrs = (map) => ({ ...fixture.raw, prs: { ...fixture.raw.prs, value: fixture.raw.prs.value.map(map) } });
const mergePr24 = (p) => (p.number === 24 ? { ...p, state: "MERGED", mergedAt: p.updatedAt } : p);
const failCiOn25 = (p) => (p.number === 25 ? { ...p, statusCheckRollup: p.statusCheckRollup.map((c) => (c.workflowName === "Status library CI" ? { ...c, status: "COMPLETED", conclusion: "FAILURE", completedAt: c.startedAt } : c)) } : p);

test("fixture: the executive summary headline counts issues, PRs and where each PR waits", () => {
    const { summary } = fixtureState();
    assert.equal(summary.headline, "Cycle c8: 1 of 4 issues became 2 PRs in 15 min. 1 waiting for review, 1 in CI.");
    assert.deepEqual([summary.issues, summary.issuesWithPrs, summary.spanMs], [4, 1, 15.2 * 60_000], "issue #21 filed to PR #25 opened");
    assert.deepEqual(summary.delivered, { merged: 0, opened: 2 });
    assert.deepEqual(summary.inProgress, { workers: 1, waitingForRunner: 0, issuesInWork: [22], prsInCi: [25] });

    const merged = buildState(withPrs(mergePr24)).summary;
    assert.equal(merged.headline, "Cycle c8: 1 of 4 issues became 2 PRs in 15 min. 1 merged, 1 in CI.");
    assert.deepEqual(merged.delivered, { merged: 1, opened: 2 });
});

test("fixture: Needs you lists blocking problems first, then PRs waiting for review, each with its drawer handle", () => {
    const entries = (summary) => summary.needsYou.entries.map((e) => [e.text, e.open]);
    const failing = buildState(withPrs(failCiOn25)).summary;
    assert.deepEqual(entries(failing), [["#23 blocked (aw:blocked)", "item:23"], ["#25 CI failing", "pr:25"], ["#24 waiting for review", "pr:24"]]);
    assert.deepEqual([failing.needsYou.count, failing.needsYou.blocking, failing.needsYou.review], [3, 2, 1]);
    assert.match(failing.headline, /\. 1 waiting for review, 1 failing CI\.$/);

    // No failures: #23 is not blocked and its worker run succeeded; an advisory size note never needs a person.
    const raw = withPrs((p) => (p.number === 24 ? { ...p, additions: 500 } : p));
    const clean = buildState({
        ...raw,
        issues: { ...raw.issues, value: raw.issues.value.map((i) => (i.number === 23 ? { ...i, labels: i.labels.filter((l) => l.name !== "aw:blocked") } : i)) },
        runs: { ...raw.runs, value: raw.runs.value.map((r) => (r.databaseId === 206 ? { ...r, conclusion: "success" } : r)) },
    });
    assert.deepEqual(clean.narrative.attention.map((a) => a.text), ["#24 over the 400-line budget (advisory)"]);
    assert.deepEqual(entries(clean.summary), [["#24 waiting for review", "pr:24"]]);
    assert.equal(clean.summary.needsYou.blocking, 0);
});

test("fixture: cost shows measured AIC only, says when it is not measured, and per merged PR once one merges", () => {
    const { cost } = fixtureState().summary;
    assert.equal(Number(cost.aic.toFixed(2)), 73.25);
    assert.deepEqual([cost.status, cost.perMergedPr, cost.note], ["measured", null, "1 run not measured yet"], "the running worker is not measured yet");
    assert.equal(Number(buildState(withPrs(mergePr24)).summary.cost.perMergedPr.toFixed(2)), 73.25);

    const unmeasured = buildState({ ...fixture.raw, usage: { ...fixture.raw.usage, status: "unavailable", records: {} } });
    assert.equal(unmeasured.usage.total.aic, 0, "the roll-up total is 0 when nothing was measured");
    assert.deepEqual([unmeasured.summary.cost.status, unmeasured.summary.cost.aic, unmeasured.summary.cost.perMergedPr], ["unavailable", null, null], "the summary says not measured instead of 0");
    assert.equal(unmeasured.summary.cost.note, "gh aw logs data unavailable");
    const pending = buildState({ ...fixture.raw, usage: { ...fixture.raw.usage, status: "ok", records: {} } }).summary.cost;
    assert.deepEqual([pending.status, pending.aic, pending.note], ["pending", null, "Collecting from gh aw logs"]);
});

test("intake-to-worker lineage comes from dispatch_workflow run IDs when gh-aw lineage is absent", () => {
    const records = { ...fixture.raw.usage.records, 203: { ...fixture.raw.usage.records[203], safeOutputs: [{ type: "dispatch_workflow", status: "success", runId: 206 }] } };
    const state = buildState({ ...fixture.raw, usage: { ...fixture.raw.usage, records, lineage: {} } });
    assert.equal(state.runs[206].dispatchedBy, 203);
    assert.equal(state.runs[205].dispatchedBy, null);
});

test("fixture: the stack chains main -> PR 24 -> PR 25 with budget and CI per PR", () => {
    const state = fixtureState();
    assert.equal(state.stacks.stacks.length, 1, "the unrelated human PR is not a factory PR");
    const [stack] = state.stacks.stacks;
    assert.equal(stack.root, "main");
    assert.deepEqual(stack.prs.map((p) => [p.number, p.position, p.changed, p.ci.state, p.size.state]), [[24, 1, 15, "passed", "passed"], [25, 2, 58, "running", "passed"]]);
    assert.equal(stack.complete, true);
    assert.deepEqual(stack.mergeOrder, [24, 25]);
    assert.deepEqual(stack.prs.map((p) => p.mergesAfter), [null, 24], "part 2 is gated on part 1 merging");
    assert.equal(state.stations.find((s) => s.id === "review").statusText, "1 awaiting human review");
});

test("fixture: usage rolls up the current cycle only, per opened PR and only per merged PR once one merges", () => {
    const state = fixtureState();
    const total = state.usage.total;
    assert.equal(Number(total.aic.toFixed(2)), 73.25);
    assert.deepEqual([total.measured, total.pending, total.noAgent, total.runs], [3, 1, 1, 5]);
    assert.equal(Number(state.signals.aicPerOpenedPr.toFixed(3)), Number((73.25 / 2).toFixed(3)));
    assert.equal(state.signals.aicPerMergedPr, null, "nothing merged, so no per-merged-PR figure");
    const merged = buildState({ ...fixture.raw, prs: { ...fixture.raw.prs, value: fixture.raw.prs.value.map((p) => p.number === 24 ? { ...p, state: "MERGED", mergedAt: p.updatedAt } : p) } });
    assert.equal(Number(merged.signals.aicPerMergedPr.toFixed(2)), 73.25);
    assert.equal(state.usage.panel.status, "partial");
    assert.deepEqual(state.usage.byStage.map((r) => r.key), ["intake", "worker"], "the plain Actions assessment calls no model in CI");
    assert.equal(state.runs[202].usage, null, "no usage at all, rather than 'no tokens'");
    assert.equal(state.runs[209].usage.state, "no-agent");
    assert.equal(state.runs[209].outcome.state, "skipped");
    assert.equal(state.runs[205].dispatchedBy, 203);
});

test("fixture: earlier cycles keep separate totals; dry-run resets do not split cycles", () => {
    const state = fixtureState();
    assert.equal(state.cycle.resetRunId, 201);
    assert.equal(state.cycle.history.length, 2);
    const [previous, first] = state.cycle.history;
    assert.equal(previous.id, "c6");
    assert.equal(previous.runs, 3);
    assert.equal(previous.failedRuns, 1);
    assert.equal(previous.prsOpened, 0);
    assert.equal(previous.prFallbacks, 1, "a PR that fell back to an issue is not a delivered PR");
    assert.equal(Number(previous.usage.aic.toFixed(2)), 77.13);
    assert.equal(first.runs, 0);
});

test("fixture: assessment comes from the labeled artifact with severity counts", () => {
    const { data, panel } = fixtureState().assessment;
    assert.equal(data.source, "artifact");
    assert.equal(data.findings.length, 5);
    assert.equal(data.apisAnalyzed, 2105);
    assert.deepEqual(data.packages, { total: 22, flagged: 3 });
    assert.equal(data.tool.version, "1.1.946");
    assert.deepEqual(data.findings.filter((f) => f.issue === 21).map((f) => f.key), ["Project.0002@src/Status", "Project.0002@tests/Status.Tests"], "a grouped item links every finding it covers");
    assert.equal(data.findings[0].severity, "Mandatory");
    assert.equal(panel.status, "ok");
});

test("fixture: the item evidence trail runs finding -> intake -> issue -> worker -> PRs -> CI trigger with the item's own totals", () => {
    const item = fixtureState().items.items.find((i) => i.number === 21);
    assert.deepEqual(item.evidence.map((r) => r.hop), ["finding", "finding", "intake", "issue", "worker", "pr", "pr", "ci-trigger"]);
    const [finding, , intake, , worker, part1, part2, trigger] = item.evidence;
    assert.deepEqual([trigger.runId, trigger.conclusion, trigger.failed], [210, "success", false]);
    assert.equal(trigger.aic, undefined, "plain Actions plumbing carries no spend");
    assert.deepEqual([finding.severity, finding.ruleId, finding.file], ["Mandatory", "Project.0002", "src/Status/Status.csproj"]);
    assert.match(finding.url, /assessment\.md$/, "findings link to the report, not the run");
    assert.deepEqual([intake.runId, intake.sharedBy, intake.model], [203, 3, "claude-haiku-5.5"]);
    assert.deepEqual([worker.runId, worker.model, worker.effort, worker.aic, worker.tokens], [204, "claude-sonnet-5.5", "high", 41.8, 7400 + 11800 + 1590000 + 70100]);
    assert.deepEqual([part1.position, part1.of, part1.changed, part1.ci.state, part2.ci.state, part2.size.state], [1, 2, 15, "passed", "running", "passed"]);
    assert.equal(item.totals.aic, 41.8, "worker runs only; the shared intake run is excluded");
    assert.equal(item.totals.open, true);
    assert.equal(item.totals.wallClockMs, Date.parse(fixture.raw.now) - Date.parse(item.createdAt));
    const queued = fixtureState().items.items.find((i) => i.number === 19);
    assert.deepEqual([queued.totals.aic, queued.totals.tokens, queued.totals.workerRuns], [null, null, 0], "no runs means no spend, not zero");
});

test("parseFrontmatter reads nested scalars and skips lists and block scalars", () => {
    const fm = parseFrontmatter([
        "---", "name: \"AW Demo: Worker\"", "engine:", "  id: copilot", "  model: router/balanced", "timeout-minutes: 30 # agent and validation",
        "steps:", "  - name: Load", "    run: |", "      echo key: value", "safe-outputs:", "  create-pull-request:", "    max: 1", "    fallback-as-issue: false",
        "  labels: [a, b]", "---", "# body: not frontmatter",
    ].join("\n"));
    assert.deepEqual(fm, {
        name: "AW Demo: Worker", engine: { id: "copilot", model: "router/balanced" }, "timeout-minutes": 30, steps: {},
        "safe-outputs": { "create-pull-request": { max: 1, "fallback-as-issue": false }, labels: "[a, b]" },
    });
    assert.equal(parseFrontmatter("no frontmatter"), null);
});

test("fixture: policy comes from the workflow sources, with observed models from gh-aw", () => {
    const { policy } = fixtureState();
    assert.equal(policy.status, "ok");
    assert.deepEqual([policy.intake.model, policy.intake.maxIssues, policy.intake.maxDispatch, policy.intake.timeoutMinutes], ["router/economy", 3, 3, 15]);
    assert.deepEqual([policy.worker.model, policy.worker.observedModels, policy.worker.maxPrs, policy.worker.timeoutMinutes, policy.worker.fallbackAsIssue], [null, ["claude-sonnet-5.5"], 1, 30, false]);
    assert.deepEqual([policy.lineBudget, policy.wipLimit, policy.retries], [400, 3, null]);
    assert.deepEqual([policy.intake.maxAiCredits.value, policy.intake.maxDailyAiCredits.value, policy.worker.maxAiCredits.value, policy.worker.maxDailyAiCredits], [10, 100, 60, null]);
    assert.equal(policy.worker.threatDetection, true);
    assert.equal(policyOf({ ok: false, at: "t", error: "gh: 502" }, mergeConfig(), []).status, "unavailable");
    const capped = policyOf({ ok: true, at: "t", value: { worker: { path: "w.md", text: "---\nsafe-outputs:\n  threat-detection: false\nmax-ai-credits: -1\n---" } } }, mergeConfig(), []);
    assert.equal(capped.status, "partial", "intake source missing");
    assert.deepEqual(capped.worker.maxAiCredits, { value: null, disabled: true, raw: "-1" });
    assert.equal(capped.worker.threatDetection, false);
});

test("parseCredits reads gh-aw AIC caps; runs show the share of their cap they used", () => {
    assert.deepEqual(parseCredits(60), { value: 60, disabled: false, raw: "60" });
    assert.equal(parseCredits("500K").value, 500_000);
    assert.equal(parseCredits("2m").value, 2_000_000);
    assert.equal(parseCredits("-1").disabled, true);
    assert.equal(parseCredits("lots").invalid, true);
    assert.equal(parseCredits(undefined), null);
    const state = fixtureState();
    const lane = state.lanes.lanes.find((l) => l.runId === 204);
    assert.equal(lane.cap, 60);
    assert.equal(lane.capPct, (lane.usage.aic / 60) * 100);
    assert.equal(state.lanes.lanes.find((l) => l.runId === 205).capPct, null, "no percentage while the run has no measurement");
    const trail = state.items.items.find((i) => i.number === 21).evidence;
    assert.equal(trail.find((r) => r.hop === "intake").cap, 10);
    assert.equal(trail.find((r) => r.hop === "worker").cap, 60);
    assert.equal(buildRunDetail(fixture.raw, 204, null).cap, 60);
});

test("parseResetPlan counts the dry run's timestamped plan lines and ignores the echoed script", () => {
    const log = [
        "2026-12-17T02:32:39.1Z   core.info(`${dryRun ? \"[dry run] \" : \"\"}${description}`);",
        "  core.info(`${dryRun ? \"[dry run] \" : \"\"}${description}`);",
        "2026-12-17T02:32:40.1Z [dry run] Cancel AW Demo: Worker run 9 (in_progress)",
        "2026-12-17T02:32:40.2Z [dry run] Close PR #30",
        "2026-12-17T02:32:40.3Z [dry run] Delete branch modernize/c7-i28-p1 (head of PR #30)",
        "2026-12-17T02:32:40.4Z [dry run] Relabel PR #30: remove aw-demo; add aw-demo-archived",
        "2026-12-17T02:32:40.5Z [dry run] Close issue #28",
        "2026-12-17T02:32:40.6Z [dry run] Relabel issue #28: remove aw-demo, aw:pr-opened; add aw-demo-archived",
        "2026-12-17T02:32:40.7Z [dry run] Close workflow failure report #12",
        "2026-12-17T02:32:40.8Z [dry run] Cancel AW Demo: Assessment run 7 (queued)",
        "2026-12-17T02:32:40.9Z [dry run] Delete assessment output: artifact modernization-assessment 55 (run 7)",
        "2026-12-17T02:32:41.0Z [dry run] Delete issue #29",
    ].join("\n");
    const plan = parseResetPlan(log);
    assert.equal(plan.actions.length, 10);
    assert.deepEqual(plan.counts, { runs: 2, prs: 1, branches: 1, issues: 1, deletedIssues: 1, archived: 2, reports: 1, assessment: 1, restart: 0, other: 0 });
    assert.equal(parseResetPlan("2026-12-17T02:32:41Z Cleaning up orphan processes").nothing, true);
});

test("parseResetPlan reads plan lines from a log with ANSI colour codes", () => {
    const log = [
        "2026-12-17T05:49:45.2872954Z \x1b[36;1mset -euo pipefail\x1b[0m",
        "2026-12-17T05:49:45.2875112Z \x1b[36;1m  core.info(`[dry run] ${description}`);\x1b[0m",
        "2026-12-17T05:49:56.0867074Z [dry run] Close PR #56",
        "2026-12-17T05:49:56.3042124Z \x1b[33m[dry run] Delete branch modernize/c12-i50-p2 (head of PR #56)\x1b[0m",
    ].join("\n");
    const plan = parseResetPlan(log);
    assert.deepEqual(plan.actions.map((a) => a.text), ["Close PR #56", "Delete branch modernize/c12-i50-p2 (head of PR #56)"]);
    assert.equal(plan.counts.prs, 1);
    assert.equal(plan.counts.branches, 1);
});

test("unavailable sources produce unavailable panels instead of empty ones", () => {
    const down = { ok: false, at: "2026-12-17T10:40:00Z", error: "gh: HTTP 502" };
    const state = buildState({ repo: "o/r", fetchedAt: "2026-12-17T10:40:00Z", issues: down, prs: down, runs: down, assessment: down, jobs: {}, annotations: {} });
    assert.equal(state.overall, "unavailable");
    assert.equal(state.items.panel.status, "unavailable");
    assert.equal(state.lanes.panel.status, "unavailable");
    assert.equal(state.assessment.panel.status, "unavailable");
    assert.equal(state.assessment.data, null);
});

test("buildRunDetail returns jobs and the audit for the drawer", () => {
    const detail = buildRunDetail(fixture.raw, 204, fixture.audits[204]);
    assert.equal(detail.kind, "worker");
    assert.equal(detail.jobs.length, 5);
    assert.equal(detail.audit.value.detectionModel, "claude-haiku-5.5");
    assert.equal(detail.usage.model, "claude-sonnet-5.5");
    assert.equal(buildRunDetail(fixture.raw, 999, null), null);
});
