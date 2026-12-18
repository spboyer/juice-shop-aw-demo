// TEST FIXTURE — synthetic data, not from GitHub.
// One demo cycle with three parallel worker runs, a dedupe-skipped intake run
// and an earlier cycle. The story: #21 retargets the library and then its tests
// to net10.0 as a two-part PR stack; #22 upgrades Newtonsoft.Json (running);
// #23 replaces deprecated xunit and is blocked by failing tests; #19 is a
// legacy (pre-marker) item. #21's marker lists both target-framework findings
// in "findings", a proposed optional v1 field for grouped items. Shapes match what data.mjs collects (gh issue/pr/run list,
// the Actions jobs API, annotations, and slimmed `gh aw logs --json -v` records).
// Used by tests/model.test.mjs and, for layout review only, by
// `node preview.mjs --fixture tests/fixtures/parallel-stack.mjs`.

const BASE = Date.parse("2026-12-17T10:00:00Z");
const at = (minutes) => new Date(BASE + minutes * 60_000).toISOString().replace(".000Z", "Z");
const REPO = "contoso/modernize-demo";
const runUrl = (id) => `https://github.com/${REPO}/actions/runs/${id}`;
const blob = (path) => `https://github.com/${REPO}/blob/HEAD/${path}`;

// Frontmatter excerpts shaped like the demo's gh-aw workflow sources.
const INTAKE_SOURCE = `---
name: "AW Demo: Intake"
run-name: "AW Intake (\${{ inputs.cycle }})"
engine: copilot
model: router/economy
timeout-minutes: 15
max-ai-credits: 10
max-daily-ai-credits: 100
steps:
  - name: List existing finding keys
    run: |
      gh issue list --label aw-demo --json number,body
safe-outputs:
  create-issue:
    max: 3
    labels: [aw-demo, "aw:queued"]
  dispatch-workflow:
    workflows: [aw-worker]
    max: 3
---
# Modernization intake
`;
const WORKER_SOURCE = `---
name: "AW Demo: Worker"
run-name: "AW Worker #\${{ inputs.issue_number }}"
engine:
  id: copilot
  concurrency:
    group: "gh-aw-copilot-aw-worker-\${{ inputs.issue_number }}"
timeout-minutes: 30 # agent and validation
max-ai-credits: 60
safe-outputs:
  create-pull-request:
    max: 1
    fallback-as-issue: false
  add-labels:
    allowed: ["aw:pr-opened", "aw:blocked"]
    max: 1
---
# Worker
`;
// Per-workflow run numbers; an applied reset starts cycle "c<run number>".
const RESET_RUN_NUMBERS = { 101: 6, 150: 7, 201: 8 };

function run(id, workflowName, displayTitle, createdMin, endMin, conclusion) {
    const completed = endMin != null;
    return {
        databaseId: id, number: RESET_RUN_NUMBERS[id] ?? id % 100, workflowName, displayTitle,
        status: completed ? "completed" : "in_progress",
        conclusion: completed ? conclusion : "",
        createdAt: at(createdMin), startedAt: at(createdMin), updatedAt: at(completed ? endMin : createdMin + 1),
        url: runUrl(id), event: "workflow_dispatch", headBranch: "main",
    };
}

// Agentic job chain; each entry is [name, startMin, endMin|null, conclusion, runningStep].
function agenticJobs(runId, spec) {
    return spec.map(([name, start, end, conclusion, runningStep], i) => ({
        id: runId * 10 + i,
        name,
        status: end == null ? (start == null ? "queued" : "in_progress") : "completed",
        conclusion: end == null ? null : conclusion,
        startedAt: start == null ? null : at(start),
        completedAt: end == null ? null : at(end),
        url: `${runUrl(runId)}/job/${runId * 10 + i}`,
        steps: start == null ? [] : [
            { number: 1, name: "Set up job", status: "completed", conclusion: "success", startedAt: at(start), completedAt: at(start + 0.2) },
            end == null
                ? { number: 2, name: runningStep ?? `Run ${name}`, status: "in_progress", conclusion: null, startedAt: at(start + 0.2), completedAt: null }
                : { number: 2, name: `Run ${name}`, status: "completed", conclusion, startedAt: at(start + 0.2), completedAt: at(end) },
        ],
    }));
}

function record(runId, workflow, model, effort, aic, tokens, safeOutputs, extra = {}) {
    return {
        runId, workflow, engine: "copilot", model, requestedModel: "auto", effort,
        routing: { mode: workflow.includes("Intake") ? "economy" : "balanced", objective: "cost", source: "router" },
        conclusion: extra.conclusion ?? "success", failureKind: extra.failureKind ?? null,
        aic, aicCoverage: "available",
        tokens: { input: tokens[0], output: tokens[1], cacheRead: tokens[2], cacheWrite: tokens[3], requests: tokens[4] },
        byModel: [
            { model: "claude-haiku-5.5", input: 2800, output: 700, cacheRead: 0, cacheWrite: 0, requests: 1, aic: 0.07 },
            { model, input: tokens[0] - 2800, output: tokens[1] - 700, cacheRead: tokens[2], cacheWrite: tokens[3], requests: tokens[4] - 1, aic: aic - 0.07 },
        ],
        turns: 1, apiCalls: 10, safeOutputs,
        detection: "detection" in extra ? extra.detection : { conclusion: "success", promptInjection: false, secretLeak: false, maliciousPatch: false },
    };
}

const marker = (value) => `<!-- aw-factory ${JSON.stringify({ v: 1, cycle: "c8", ...value })} -->`;
const issue = (number, title, createdMin, labels, body, state = "OPEN") => ({
    number, title: `[modernize] ${title}`, state, url: `https://github.com/${REPO}/issues/${number}`,
    labels: labels.map((name) => ({ name })), body, createdAt: at(createdMin), updatedAt: at(createdMin + 1),
    closedAt: state === "CLOSED" ? at(createdMin + 30) : null,
});
const check = (name, workflowName, startMin, endMin, conclusion, jobId) => ({
    __typename: "CheckRun", name, workflowName, status: endMin == null ? "IN_PROGRESS" : "COMPLETED",
    conclusion: endMin == null ? "" : conclusion, startedAt: at(startMin), completedAt: endMin == null ? null : at(endMin),
    detailsUrl: `https://github.com/${REPO}/actions/runs/900/job/${jobId}`,
});

const ASSESSMENT_JSON = {
    settings: { targetId: "net10.0" },
    // The tool ran well before this cycle; the assessment workflow only publishes its output.
    analysisStartTime: at(-720),
    analysisEndTime: at(-719.8),
    stats: { summary: { projects: 2, issues: 5, incidents: 5 }, charts: { severity: { Mandatory: 2, Optional: 1, Potential: 2, Information: 0 } } },
    projects: [
        {
            path: "src\\Status\\Status.csproj", issues: 2,
            properties: { appName: "Status", frameworks: ["net472", "netstandard2.0"], totalApiScanned: 991, isTestProject: false },
            ruleInstances: [
                { ruleId: "NuGet.0002", projectPath: "src\\Status\\Status.csproj", location: { label: "Newtonsoft.Json 13.0.3", snippet: "Newtonsoft.Json, 13.0.3\n\nRecommendation:\n\nRemove Newtonsoft.Json, and replace with new package Newtonsoft.Json 13.0.4", properties: { PackageId: "Newtonsoft.Json", PackageVersion: "13.0.3", PackageNewVersion: "13.0.4" } } },
                { ruleId: "Project.0002", projectPath: "src\\Status\\Status.csproj", location: { snippet: "Current target framework: net472;netstandard2.0\nRecommended target framework: net10.0", properties: { CurrentTargetFramework: "net472;netstandard2.0", RecommendedTargetFramework: "net10.0" } } },
            ],
        },
        {
            path: "tests\\Status.Tests\\Status.Tests.csproj", issues: 3,
            properties: { appName: "Status.Tests", frameworks: ["net472"], totalApiScanned: 1114, isTestProject: true },
            ruleInstances: [
                { ruleId: "NuGet.0005", projectPath: "tests\\Status.Tests\\Status.Tests.csproj", location: { label: "xunit 2.9.0", snippet: "xunit, 2.9.0\n\nRecommendation:\n\nRemove xunit, and replace with new package xunit, 2.9.3", properties: { PackageId: "xunit", PackageVersion: "2.9.0", PackageNewVersion: null } } },
                { ruleId: "Project.0002", projectPath: "tests\\Status.Tests\\Status.Tests.csproj", location: { snippet: "Current target framework: net472\nRecommended target framework: net10.0", properties: { CurrentTargetFramework: "net472", RecommendedTargetFramework: "net10.0" } } },
                { ruleId: "NuGet.0002", projectPath: "tests\\Status.Tests\\Status.Tests.csproj", location: { label: "Moq 4.18.4", snippet: "Moq, 4.18.4", properties: { PackageId: "Moq", PackageVersion: "4.18.4", PackageNewVersion: "4.20.72" } } },
            ],
        },
    ],
    rules: {
        "NuGet.0002": { label: "NuGet package upgrade is recommended", severity: "Potential", effort: 1, links: [{ url: "https://go.microsoft.com/fwlink/?linkid=2262530" }] },
        "Project.0002": { label: "Project's target framework(s) needs to be changed", severity: "Mandatory", effort: 1, links: [{ url: "https://go.microsoft.com/fwlink/?linkid=2265227" }] },
        "NuGet.0005": { label: "NuGet package is deprecated", severity: "Optional", effort: 1, links: [] },
    },
};

// Run IDs: earlier cycle 1xx, current cycle 2xx; newest first like `gh run list`.
const runs = [
    run(209, "AW Demo: Intake", "AW Intake (c8)", 30, 32, "success"),
    run(208, "Status library CI", "Status library CI", 27, null, null),
    run(207, "Status library CI", "Status library CI", 25, 29, "success"),
    run(210, "AW Demo: Stack CI trigger", "AW Stack CI trigger (AW Worker #21)", 24.6, 25.1, "success"),
    run(206, "AW Demo: Worker", "AW Worker #23", 9.3, 19, "failure"),
    run(205, "AW Demo: Worker", "AW Worker #22", 9.25, null, null),
    run(204, "AW Demo: Worker", "AW Worker #21", 9.2, 24.5, "success"),
    run(203, "AW Demo: Intake", "AW Intake (c8)", 3, 9, "success"),
    run(202, "AW Demo: Assessment", "AW Assessment (c8)", -4.5, -4.25, "success"),
    run(201, "AW Demo: Reset", "AW Demo: Reset (apply + restart)", -5, -4.6, "success"),
    run(150, "AW Demo: Reset", "AW Demo: Reset (dry run)", -20, -19.5, "success"),
    run(104, "AW Demo: Worker", "AW Demo: Worker", -80, -73, "success"),
    run(103, "AW Demo: Worker", "AW Demo: Worker", -95, -90, "failure"),
    run(102, "AW Demo: Intake", "AW Demo: Intake", -100, -95, "success"),
    run(101, "AW Demo: Reset", "AW Demo: Reset (apply + restart)", -120, -119, "success"),
];

const jobs = {
    209: agenticJobs(209, [["activation", 30.2, 30.6, "success"], ["agent", null, 30.7, "skipped"], ["conclusion", 31, 32, "success"]]),
    206: agenticJobs(206, [["activation", 9.6, 10, "success"], ["agent", 10.2, 19, "failure"], ["conclusion", null, null, null]]),
    205: agenticJobs(205, [["activation", 11.5, 12, "success"], ["agent", 12.2, 25, "success"], ["detection", 25.3, null, null, "Execute threat detection with AWF"]]),
    204: agenticJobs(204, [["activation", 9.5, 9.9, "success"], ["agent", 10.1, 21, "success"], ["detection", 21.2, 22.5, "success"], ["safe_outputs", 22.7, 23.6, "success"], ["conclusion", 23.8, 24.4, "success"]]),
    203: agenticJobs(203, [["activation", 3.3, 3.7, "success"], ["agent", 3.9, 7.4, "success"], ["detection", 7.5, 8.2, "success"], ["safe_outputs", 8.3, 8.8, "success"]]),
    // Plain Actions: publishes the committed Copilot modernization output, no model in CI.
    202: agenticJobs(202, [["Publish modernization assessment", -4.45, -4.27, "success"]]),
};
jobs[206][2] = { ...jobs[206][2], status: "completed", conclusion: "skipped" };

const annotations = {
    [jobs[206][1].id]: {
        ok: true, at: at(40), value: [
            { level: "failure", title: null, message: "Process completed with exit code 1." },
            { level: "failure", title: null, message: "Validation failed: dotnet test reported 3 failing tests in Status.Tests after upgrading xunit to 2.9.3. Labeled the issue aw:blocked." },
        ],
    },
};

const records = {
    209: { ...record(209, "AW Demo: Intake", "claude-haiku-5.5", "xhigh", 0, [0, 0, 0, 0, 0], []), aic: null, tokens: null, byModel: [] },
    206: record(206, "AW Demo: Worker", "claude-sonnet-5.5", "high", 29.4, [6100, 9200, 1310000, 61000, 24],
        [{ type: "add_labels", status: "success", number: 23, url: null, fallback: false }, { type: "add_comment", status: "success", number: 23, url: null, fallback: false }],
        { conclusion: "failure", failureKind: "agent_logic", detection: null }),
    204: record(204, "AW Demo: Worker", "claude-sonnet-5.5", "high", 41.8, [7400, 11800, 1590000, 70100, 29], [
        { type: "create_pull_request", status: "success", number: 24, url: `https://github.com/${REPO}/pull/24`, fallback: false },
        { type: "create_pull_request", status: "success", number: 25, url: `https://github.com/${REPO}/pull/25`, fallback: false },
        { type: "add_labels", status: "success", number: 21, url: null, fallback: false },
    ]),
    203: record(203, "AW Demo: Intake", "claude-haiku-5.5", "xhigh", 2.05, [5100, 21000, 360000, 55000, 9], [
        { type: "create_issue", status: "success", number: 21, url: `https://github.com/${REPO}/issues/21`, fallback: false },
        { type: "create_issue", status: "success", number: 22, url: `https://github.com/${REPO}/issues/22`, fallback: false },
        { type: "create_issue", status: "success", number: 23, url: `https://github.com/${REPO}/issues/23`, fallback: false },
        { type: "dispatch_workflow", status: "success", number: null, url: null, fallback: false, runId: 204 },
        { type: "dispatch_workflow", status: "success", number: null, url: null, fallback: false, runId: 205 },
        { type: "dispatch_workflow", status: "success", number: null, url: null, fallback: false, runId: 206 },
    ]),
    104: record(104, "AW Demo: Worker", "claude-sonnet-5.5", "high", 43.7, [3348, 10997, 1616853, 68797, 29], [
        { type: "create_pull_request", status: "success", number: 8, url: `https://github.com/${REPO}/issues/8`, fallback: true },
        { type: "add_labels", status: "success", number: 4, url: null, fallback: false },
    ]),
    103: record(103, "AW Demo: Worker", "claude-sonnet-5.5", "high", 31.5, [3000, 7039, 1200000, 51000, 20], [], { conclusion: "failure", failureKind: "agent_logic" }),
    102: record(102, "AW Demo: Intake", "claude-haiku-5.5", "xhigh", 1.93, [3005, 19103, 327846, 55116, 9], [
        { type: "create_issue", status: "success", number: 4, url: `https://github.com/${REPO}/issues/4`, fallback: false },
    ]),
};

const issues = [
    issue(23, "Replace deprecated xunit 2.9.0 with 2.9.3", 8.5, ["aw-demo", "aw:queued", "aw:blocked", "aw-cycle:c8"],
        `Finding: NuGet.0005@tests/Status.Tests\n${marker({ finding: "NuGet.0005@tests/Status.Tests", issue: 23, stack: null })}`),
    issue(22, "Upgrade Newtonsoft.Json to 13.0.4", 8.4, ["aw-demo", "aw:queued", "aw-cycle:c8"],
        `Finding: NuGet.0002@src/Status\n${marker({ finding: "NuGet.0002@src/Status", issue: 22, stack: null })}`),
    issue(21, "Retarget Status and Status.Tests to net10.0", 8.3, ["aw-demo", "aw:pr-opened", "aw-cycle:c8"],
        `## Parts\nFinding: Project.0002@src/Status\nFinding: Project.0002@tests/Status.Tests\n${marker({ finding: "Project.0002@src/Status", findings: ["Project.0002@src/Status", "Project.0002@tests/Status.Tests"], issue: 21, stack: null })}`),
    issue(19, "Upgrade Moq in Status.Tests", -1, ["aw-demo", "aw:queued"], "Finding: NuGet.0002@tests/Status.Tests\nSource: assessment.csv"),
    issue(10, "Upgrade Newtonsoft.Json", -98, ["aw-demo", "aw-cycle:c6"], `${marker({ cycle: "c6", finding: "NuGet.0002@src/Status", issue: 10 })}`, "CLOSED"),
];

const prs = [
    {
        number: 25, title: "Retarget Status.Tests to net10.0 (part 2 of 2)", state: "OPEN", isDraft: false,
        body: `Fixes #21\n${marker({ finding: "Project.0002@tests/Status.Tests", issue: 21, stack: { root: "main", position: 2, of: 2, base: "modernize/c8-i21-p1" } })}`,
        url: `https://github.com/${REPO}/pull/25`, headRefName: "modernize/c8-i21-p2", baseRefName: "modernize/c8-i21-p1", author: { login: "app/github-actions", is_bot: true },
        additions: 38, deletions: 20, createdAt: at(23.5), updatedAt: at(27), mergedAt: null, closedAt: null,
        labels: [{ name: "aw-demo" }, { name: "aw-cycle:c8" }], closingIssuesReferences: [{ number: 21 }],
        statusCheckRollup: [check("Build and test Status", "Status library CI", 27, null, null, 9001), check("PR size", "PR size", 24, 24.3, "SUCCESS", 9002)],
    },
    {
        number: 24, title: "Add net10.0 target framework to Status (part 1 of 2)", state: "OPEN", isDraft: false,
        body: `Part 1 of 2 for #21\n${marker({ finding: "Project.0002@src/Status", issue: 21, stack: { root: "main", position: 1, of: 2, base: "main" } })}`,
        url: `https://github.com/${REPO}/pull/24`, headRefName: "modernize/c8-i21-p1", baseRefName: "main", author: { login: "app/github-actions", is_bot: true },
        additions: 12, deletions: 3, createdAt: at(23.4), updatedAt: at(29), mergedAt: null, closedAt: null,
        labels: [{ name: "aw-demo" }, { name: "aw-cycle:c8" }], closingIssuesReferences: [],
        statusCheckRollup: [check("Build and test Status", "Status library CI", 25, 29, "SUCCESS", 9003), check("PR size", "PR size", 23.8, 24, "SUCCESS", 9004)],
    },
    {
        number: 9, title: "docs: unrelated human PR", state: "MERGED", isDraft: false, author: { login: "maintainer", is_bot: false },
        body: "Documents the contract: parses `<!-- aw-factory {...} -->` markers.\n```\n<!-- aw-factory {\"v\":1,\"cycle\":\"c8\",\"issue\":21} -->\n```",
        url: `https://github.com/${REPO}/pull/9`,
        headRefName: "docs", baseRefName: "main", additions: 5, deletions: 1, createdAt: at(1), updatedAt: at(2), mergedAt: at(2), closedAt: at(2),
        labels: [], closingIssuesReferences: [], statusCheckRollup: [],
    },
];

const ok = (value) => ({ ok: true, at: at(40), value });

export default {
    label: "Test fixture: three parallel workers, a two-part stack, a blocked and a legacy item (synthetic)",
    raw: {
        repo: REPO,
        fetchedAt: at(40),
        now: at(40),
        issues: ok(issues),
        prs: ok(prs),
        runs: ok(runs),
        jobs: Object.fromEntries(Object.entries(jobs).map(([id, value]) => [id, ok(value)])),
        annotations,
        ciAnnotations: {},
        assessment: ok({
            source: "artifact", sourceLabel: "Artifact \"modernization-assessment\" from AW Demo: Assessment run 202 (fixture)", runId: 202,
            json: ASSESSMENT_JSON, packages: { total: 22 }, notes: [],
            links: [
                { kind: "run", label: "Assessment run and artifact", url: runUrl(202) },
                { kind: "report", label: "Assessment report", url: blob("aw-demo/assessment/copilot-modernization/net10.0/assessment.md") },
                { kind: "graph", label: "Project graph", url: blob("aw-demo/assessment/copilot-modernization/net10.0/assessment/project-graph.md") },
                { kind: "packages", label: "Package details", url: blob("aw-demo/assessment/copilot-modernization/net10.0/assessment/nuget/aggregate-packages.md") },
                { kind: "csv", label: "Findings CSV", url: blob("aw-demo/assessment/copilot-modernization/net10.0/assessment.csv") },
            ],
            tool: { name: "GitHub Copilot modernization", plugin: "upgrade-agent", version: "1.1.946", versionSource: "aw-demo/assessment/README.md" },
        }),
        configSource: { found: false, path: ".github/aw-factory.json", url: null, error: null },
        workflowNames: ["AW Demo: Assessment", "AW Demo: Intake", "AW Demo: Worker", "AW Demo: Reset", "AW Demo: Stack CI trigger", "Status library CI", "PR size"],
        policy: ok({
            intake: { path: ".github/workflows/aw-intake.md", url: blob(".github/workflows/aw-intake.md"), text: INTAKE_SOURCE },
            worker: { path: ".github/workflows/aw-worker.md", url: blob(".github/workflows/aw-worker.md"), text: WORKER_SOURCE },
        }),
        usage: { status: "ok", at: at(39), error: null, records, lineage: { 204: 203, 205: 203, 206: 203 }, attempted: {} },
        // Project-file diffs of the stack's two parts (synthetic).
        prFiles: {
            24: ok([{ filename: "src/Status/Status.csproj", patch: "@@ -2,3 +2,3 @@\n-    <TargetFrameworks>net472;netstandard2.0</TargetFrameworks>\n+    <TargetFrameworks>net472;netstandard2.0;net10.0</TargetFrameworks>" }]),
            25: ok([{ filename: "tests/Status.Tests/Status.Tests.csproj", patch: "@@ -2,3 +2,3 @@\n-    <TargetFramework>net472</TargetFramework>\n+    <TargetFrameworks>net472;net10.0</TargetFrameworks>" }]),
        },
        deprecations: {},
    },
    audits: {
        204: {
            status: "ok", at: at(39), value: {
                detectionModel: "claude-haiku-5.5", detectionRequests: 2,
                verdict: { promptInjection: false, secretLeak: false, maliciousPatch: false },
                tools: [{ name: "bash", calls: 24 }, { name: "edit", calls: 6 }, { name: "github.list_issues", calls: 2 }],
                safeOutputTypes: { create_pull_request: 2, add_labels: 1 },
                firewall: { total: 163, allowed: 163, blocked: 0 }, mcp: { servers: 2, failed: 0, errors: 0 }, turns: 1,
                keyFindings: [{ title: "Workflow Completed Successfully", severity: "info" }],
            },
        },
    },
};
