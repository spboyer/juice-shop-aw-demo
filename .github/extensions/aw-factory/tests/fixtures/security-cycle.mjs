// Synthetic security cycle for layout review and tests. Cycle c3 triaged four
// alerts: three take the Copilot Autofix route and one takes the Copilot cloud
// agent route, in mixed states:
//   #21 autofix  cs:78   PR #31 merged, alert fixed
//   #22 autofix  cs:81   PR #32 open, CI running
//   #23 autofix  cs:90   blocked: no autofix available
//   #24 copilot  dep:12  draft PR #33 on copilot/*, CI held for workflow approval
// One c2 item (#18, fixed) gives the history panel a previous cycle.
// Not real data: the canvas shows a permanent "Fixture data" notice.
const REPO = "spboyer/juice-shop-aw-demo";
const GH = `https://github.com/${REPO}`;
const NOW = "2026-12-16T15:20:00Z";

const label = (name) => ({ name });
const at = (minutes) => new Date(Date.parse("2026-12-16T15:00:00Z") + minutes * 60_000).toISOString();

const marker = (value) => `<!-- aw-factory ${JSON.stringify({ v: 1, stack: null, ...value })} -->`;

function issue(number, { title, cycle, route, finding, alerts, pr, state = "OPEN", labels = [], createdAt, closedAt = null, comments = [] }) {
    const lines = [
        marker({ cycle, finding, issue: number, route, alerts, ...(pr ? { pr } : {}) }),
        "",
        `${title}.`,
        "",
        `Finding: ${finding}`,
        `Route: ${route}`,
        `Alerts: ${alerts.join(", ")}`,
        ...(pr ? [`PR: #${pr}`] : []),
    ];
    return {
        number,
        title: `[security] ${title}`,
        state,
        labels: [label("aw-demo"), label(`aw-cycle:${cycle}`), label(`aw-route:${route}`), ...labels.map(label)],
        body: lines.join("\n"),
        url: `${GH}/issues/${number}`,
        createdAt,
        updatedAt: closedAt ?? createdAt,
        closedAt,
        comments,
    };
}

function run(databaseId, { workflowName, displayTitle, status = "completed", conclusion = "success", createdAt, updatedAt, headBranch = "main", event = "workflow_dispatch", number }) {
    return {
        databaseId,
        number: number ?? databaseId % 1000,
        workflowName,
        displayTitle,
        status,
        conclusion: status === "completed" ? conclusion : null,
        createdAt,
        startedAt: createdAt,
        updatedAt: updatedAt ?? createdAt,
        url: `${GH}/actions/runs/${databaseId}`,
        event,
        headBranch,
    };
}

const check = (name, workflowName, status, conclusion, runId) => ({
    __typename: "CheckRun",
    name,
    workflowName,
    status,
    conclusion: status === "COMPLETED" ? conclusion : "",
    detailsUrl: `${GH}/actions/runs/${runId}`,
});

const steps = (start, names, { running = false } = {}) => names.map((name, i) => {
    const last = i === names.length - 1;
    const active = running && last;
    return {
        number: i + 1,
        name,
        status: active ? "in_progress" : "completed",
        conclusion: active ? null : "success",
        startedAt: at(start + i * 0.4),
        completedAt: active ? null : at(start + (i + 1) * 0.4),
    };
});

const job = (id, name, start, end, stepNames, { running = false } = {}) => ({
    id,
    name,
    status: running ? "in_progress" : "completed",
    conclusion: running ? null : "success",
    startedAt: at(start),
    completedAt: running ? null : at(end),
    url: `${GH}/actions/runs/0/job/${id}`,
    steps: steps(start, stepNames, { running }),
});

const FIX_STEPS = ["Read issue contract", "Request Copilot Autofix", "Push secfix branch", "Open PR"];
const COPILOT_STEPS = ["Read issue contract", "Assign Copilot cloud agent", "Link PR to issue"];

const issues = [
    issue(18, { title: "Hardcoded JWT secret in lib/insecurity.ts", cycle: "c2", route: "autofix", finding: "cs:64", alerts: [64], pr: null, state: "CLOSED",
        createdAt: "2026-12-16T13:02:00Z", closedAt: "2026-12-16T13:14:00Z" }),
    issue(21, { title: "SQL injection in routes/login.ts", cycle: "c3", route: "autofix", finding: "cs:78", alerts: [78], pr: 31, state: "CLOSED",
        createdAt: at(2), closedAt: at(13) }),
    issue(22, { title: "Reflected XSS in routes/search.ts", cycle: "c3", route: "autofix", finding: "cs:81", alerts: [81], pr: 32, labels: ["aw:pr-opened"],
        createdAt: at(2.2) }),
    issue(23, { title: "DOM XSS in frontend track-result component", cycle: "c3", route: "autofix", finding: "cs:90", alerts: [90], labels: ["aw:blocked"],
        createdAt: at(2.4),
        comments: [{ author: "github-actions", createdAt: at(4.5), body: "**Blocked:** no autofix available for this alert (js/xss-through-dom). A person needs to fix it." }] }),
    issue(24, { title: "jsonwebtoken 0.4.0 has a critical signature bypass", cycle: "c3", route: "copilot", finding: "dep:npm/jsonwebtoken@package.json", alerts: [12], pr: 33, labels: ["aw:pr-opened"],
        createdAt: at(2.6) }),
];

const prs = [
    {
        number: 31, title: "fix(security): SQL injection in routes/login.ts", state: "MERGED",
        body: `${marker({ cycle: "c3", finding: "cs:78", issue: 21, route: "autofix", alerts: [78] })}\n\nCopilot Autofix for code scanning alert #78.\n\nFixes #21`,
        url: `${GH}/pull/31`, headRefName: "secfix/c3-i21-cs78", baseRefName: "main", additions: 6, deletions: 3,
        createdAt: at(4), updatedAt: at(10), mergedAt: at(10), closedAt: at(10),
        labels: [label("aw-demo"), label("aw-cycle:c3"), label("aw-route:autofix")], isDraft: false,
        statusCheckRollup: [check("Build and lint server", "Juice Shop CI", "COMPLETED", "SUCCESS", 9100031), check("PR size", "PR size", "COMPLETED", "SUCCESS", 9200031)],
        closingIssuesReferences: [{ number: 21 }], author: { login: "spboyer" }, assignees: [], autoMergeRequest: { enabledAt: at(4) },
    },
    {
        number: 32, title: "fix(security): reflected XSS in routes/search.ts", state: "OPEN",
        body: `${marker({ cycle: "c3", finding: "cs:81", issue: 22, route: "autofix", alerts: [81] })}\n\nCopilot Autofix for code scanning alert #81.\n\nFixes #22`,
        url: `${GH}/pull/32`, headRefName: "secfix/c3-i22-cs81", baseRefName: "main", additions: 14, deletions: 5,
        createdAt: at(5), updatedAt: at(16), mergedAt: null, closedAt: null,
        labels: [label("aw-demo"), label("aw-cycle:c3"), label("aw-route:autofix")], isDraft: false,
        statusCheckRollup: [check("Build and lint server", "Juice Shop CI", "IN_PROGRESS", null, 9100032), check("PR size", "PR size", "COMPLETED", "SUCCESS", 9200032)],
        closingIssuesReferences: [{ number: 22 }], author: { login: "spboyer" }, assignees: [], autoMergeRequest: { enabledAt: at(5) },
    },
    {
        number: 33, title: "Upgrade jsonwebtoken to 9.0.0 to fix signature bypass", state: "OPEN",
        body: "Upgrades jsonwebtoken and adapts lib/insecurity.ts to the v9 verify API.\n\nFixes #24",
        url: `${GH}/pull/33`, headRefName: "copilot/fix-jsonwebtoken-signature", baseRefName: "main", additions: 38, deletions: 21,
        createdAt: at(6), updatedAt: at(17), mergedAt: null, closedAt: null,
        labels: [label("aw-demo"), label("aw-cycle:c3"), label("aw-route:copilot")], isDraft: true,
        statusCheckRollup: [],
        closingIssuesReferences: [{ number: 24 }], author: { login: "spboyer" }, assignees: [{ login: "Copilot" }], autoMergeRequest: null,
    },
];

const runs = [
    run(8800020, { workflowName: "Security Factory: Intake", displayTitle: "Security Intake (c2)", createdAt: "2026-12-16T13:00:00Z", updatedAt: "2026-12-16T13:02:30Z", number: 2 }),
    run(8800030, { workflowName: "Security Factory: Intake", displayTitle: "Security Intake (c3)", createdAt: at(0), updatedAt: at(2.8), number: 3 }),
    run(8800121, { workflowName: "Security Factory: Fix", displayTitle: "Security Fix #21", createdAt: at(2.9), updatedAt: at(4.1) }),
    run(8800122, { workflowName: "Security Factory: Fix", displayTitle: "Security Fix #22", createdAt: at(2.9), updatedAt: at(5.1) }),
    run(8800123, { workflowName: "Security Factory: Fix", displayTitle: "Security Fix #23", createdAt: at(3.0), updatedAt: at(4.6) }),
    run(8800124, { workflowName: "Security Factory: Fix", displayTitle: "Security Fix #24", createdAt: at(3.0), updatedAt: at(3.9) }),
    run(8800133, { workflowName: "Running Copilot cloud agent", displayTitle: "Running Copilot cloud agent", event: "dynamic", headBranch: "copilot/fix-jsonwebtoken-signature",
        createdAt: at(4.0), updatedAt: at(16.5) }),
    run(9100031, { workflowName: "Juice Shop CI", displayTitle: "fix(security): SQL injection in routes/login.ts", event: "pull_request", headBranch: "secfix/c3-i21-cs78", createdAt: at(4.2), updatedAt: at(9.5) }),
    run(9200031, { workflowName: "PR size", displayTitle: "fix(security): SQL injection in routes/login.ts", event: "pull_request", headBranch: "secfix/c3-i21-cs78", createdAt: at(4.2), updatedAt: at(4.6) }),
    run(9100032, { workflowName: "Juice Shop CI", displayTitle: "fix(security): reflected XSS in routes/search.ts", event: "pull_request", headBranch: "secfix/c3-i22-cs81", status: "in_progress", createdAt: at(15.5) }),
    run(9200032, { workflowName: "PR size", displayTitle: "fix(security): reflected XSS in routes/search.ts", event: "pull_request", headBranch: "secfix/c3-i22-cs81", createdAt: at(5.2), updatedAt: at(5.6) }),
    run(9100033, { workflowName: "Juice Shop CI", displayTitle: "Upgrade jsonwebtoken to 9.0.0 to fix signature bypass", event: "pull_request", headBranch: "copilot/fix-jsonwebtoken-signature",
        conclusion: "action_required", createdAt: at(16.6), updatedAt: at(16.6) }),
    run(8800180, { workflowName: "Security Factory: Sync", displayTitle: "Security Factory: Sync", event: "pull_request_target", createdAt: at(10.2), updatedAt: at(10.6) }),
];

const jobs = {
    8800121: job(71, "fix", 2.95, 4.05, FIX_STEPS),
    8800122: job(72, "fix", 2.95, 5.05, FIX_STEPS),
    8800123: job(73, "fix", 3.05, 4.55, ["Read issue contract", "Request Copilot Autofix", "Block issue"]),
    8800124: job(74, "fix", 3.05, 3.85, COPILOT_STEPS),
    8800133: job(75, "copilot", 4.1, 16.4, ["Prepare Copilot", "Start MCP servers", "Processing request", "Clean up"]),
};

const intakePolicy = `---
name: "Security Factory: Intake"
run-name: "Security Intake (c\${{ github.run_number }})"
on:
  workflow_dispatch:
  schedule: daily
engine:
  id: copilot
  model: claude-sonnet-4.5
timeout-minutes: 15
max-ai-credits: 10
safe-outputs:
  create-issue:
    max: 4
  dispatch-workflow:
    workflows: [security-fix]
    max: 4
---
Triage open code scanning and Dependabot alerts into factory issues.
`;

const csOpen = [
    [81, "critical", "js/reflected-xss"], [90, "medium", "js/xss-through-dom"],
    [91, "high", "js/sql-injection"], [92, "high", "js/sql-injection"], [93, "high", "js/code-injection"],
    [94, "critical", "js/hardcoded-credentials"], [95, "medium", "js/missing-rate-limiting"], [96, "medium", "js/missing-rate-limiting"],
    [97, "low", "js/unused-local-variable"], [98, "high", "js/path-injection"], [99, "medium", "js/insecure-randomness"],
    [100, "high", "js/server-side-unvalidated-url-redirection"], [101, null, "js/log-injection"],
].map(([number, severity, rule]) => ({ number, severity, rule }));

const depOpen = [
    [12, "critical", "jsonwebtoken"], [13, "high", "express-jwt"], [14, "high", "sanitize-html"], [15, "medium", "marsdb"],
    [16, "moderate", "notevil"], [17, "moderate", "lodash"], [18, "low", "socket.io"], [19, "high", "crypto-js"],
].map(([number, severity, rule]) => ({ number, severity, rule }));

const alertState = (state, severity, rule, path, number, fixedAt = null) => ({
    ok: true, at: NOW,
    value: { state, severity, rule, path, fixedAt, url: `${GH}/security/${path === "package.json" ? "dependabot" : "code-scanning"}/${number}` },
});

export default {
    label: "Security cycle c3: 3 Autofix + 1 Copilot cloud agent item in mixed states",
    raw: {
        repo: REPO,
        fetchedAt: NOW,
        now: NOW,
        config: undefined,
        configSource: { path: ".github/aw-factory.json", url: `${GH}/blob/HEAD/.github/aw-factory.json`, found: true, error: null },
        issues: { ok: true, at: NOW, value: issues },
        prs: { ok: true, at: NOW, value: prs },
        runs: { ok: true, at: NOW, value: runs },
        alerts: {
            codeScanning: { ok: true, at: NOW, value: csOpen },
            dependabot: { ok: true, at: NOW, value: depOpen },
        },
        copilotWork: {
            33: { ok: true, at: NOW, value: [{ event: "copilot_work_started", at: at(4) }, { event: "copilot_work_finished", at: at(16.5) }] },
        },
        alertStates: {
            "cs:78": alertState("fixed", "high", "js/sql-injection", "routes/login.ts", 78, at(13)),
            "cs:81": alertState("open", "critical", "js/reflected-xss", "routes/search.ts", 81),
            "cs:90": alertState("open", "medium", "js/xss-through-dom", "frontend/src/app/track-result/track-result.component.ts", 90),
            "dep:12": alertState("open", "critical", "jsonwebtoken", "package.json", 12),
            "cs:64": alertState("fixed", "critical", "js/hardcoded-credentials", "lib/insecurity.ts", 64, "2026-12-16T13:14:00Z"),
        },
        policy: { ok: true, at: NOW, value: { intake: { path: ".github/workflows/sec-intake.md", url: `${GH}/blob/HEAD/.github/workflows/sec-intake.md`, text: intakePolicy } } },
        jobs: Object.fromEntries(Object.entries(jobs).map(([id, j]) => [id, { ok: true, at: NOW, value: [j] }])),
        annotations: {},
        usage: {
            status: "ok",
            at: NOW,
            records: {
                8800030: {
                    runId: 8800030, workflow: "Security Factory: Intake", engine: "copilot", model: "claude-sonnet-4.5", conclusion: "success",
                    aic: 3.4, aicCoverage: "complete", turns: 14,
                    tokens: { input: 182_400, output: 6_900, cacheRead: 121_000, cacheWrite: 0, requests: 14 },
                    safeOutputs: [
                        ...[21, 22, 23, 24].map((n) => ({ type: "create_issue", status: "success", number: n, url: `${GH}/issues/${n}`, runId: null })),
                        ...[8800121, 8800122, 8800123, 8800124].map((id) => ({ type: "dispatch_workflow", status: "success", number: null, url: null, runId: id })),
                    ],
                },
                8800020: {
                    runId: 8800020, workflow: "Security Factory: Intake", engine: "copilot", model: "claude-sonnet-4.5", conclusion: "success",
                    aic: 2.1, aicCoverage: "complete", turns: 9,
                    tokens: { input: 96_000, output: 3_100, cacheRead: 60_000, cacheWrite: 0, requests: 9 },
                    safeOutputs: [{ type: "create_issue", status: "success", number: 18, url: `${GH}/issues/18`, runId: null }],
                },
            },
            lineage: {},
        },
    },
};
