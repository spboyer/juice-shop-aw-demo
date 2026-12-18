// Pure functions that turn raw GitHub and gh-aw data into the canvas state.
// No I/O lives here, so every rule is unit-tested against labeled fixtures
// (see tests/). data.mjs collects the raw input; page.html renders the output.
//
// The security factory: open code scanning and Dependabot alerts -> gh-aw intake
// files one issue per fix -> a deterministic fix run calls Copilot Autofix (route
// autofix) or assigns the Copilot cloud agent (route copilot) -> the PR passes the
// CI and PR size gates and auto-merges -> the alert flips to fixed.

export const DEFAULT_CONFIG = Object.freeze({
    labels: { demo: "aw-demo", queued: "aw:queued", prOpened: "aw:pr-opened", blocked: "aw:blocked", cyclePrefixes: ["aw-cycle:"], routePrefix: "aw-route:" },
    workflows: {
        intake: "Security Factory: Intake",
        fix: "Security Factory: Fix",
        sync: "Security Factory: Sync",
        reset: "Security Factory: Reset",
        agent: "Running Copilot cloud agent",
        ci: ["Juice Shop CI"],
        sizeCheck: "PR size",
    },
    alerts: { codeScanning: true, dependabot: true },
    wipLimit: 4,
    wip: { autofix: 3, copilot: 1 },
    lineBudget: 400,
    autoMerge: true,
    branchPrefixes: ["secfix/", "copilot/"],
    resetWorkflowFile: "sec-reset.yml",
});

const AGENTIC_KINDS = ["intake"];
const FIXER_KINDS = ["fix", "agent"];
const JOB_LABEL = { pre_activation: "pre-activation", activation: "activation", agent: "agent", detection: "threat detection", safe_outputs: "safe outputs", conclusion: "conclusion" };
const GENERIC_ANNOTATION = /^Process completed with exit code \d+\.?$/i;
// A marker is a real HTML comment starting a line, outside fenced code, so a PR
// or issue that documents the marker (in backticks or a code block) has none.
const MARKER_RE = /^<!--\s*aw-factory\s+(\{[\s\S]*?\})\s*-->/m;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const SEVERITIES = ["critical", "high", "medium", "low"];
const SOURCE_NAME = { cs: "CodeQL", dep: "Dependabot" };
const CLOSED_ALERT_STATES = ["fixed"];

// ---------------------------------------------------------------- config

export function mergeConfig(override) {
    const base = structuredClone(DEFAULT_CONFIG);
    if (!override || typeof override !== "object") return base;
    for (const key of ["wipLimit", "lineBudget"]) {
        if (Number.isInteger(override[key]) && override[key] > 0) base[key] = override[key];
    }
    if (typeof override.autoMerge === "boolean") base.autoMerge = override.autoMerge;
    for (const section of ["labels", "workflows", "alerts", "wip"]) {
        if (override[section] && typeof override[section] === "object") Object.assign(base[section], override[section]);
    }
    // Names used by the shared .github/aw-factory.json.
    const { labels, workflows } = base;
    if (typeof labels.item === "string") labels.demo = labels.item;
    if (typeof labels.cyclePrefix === "string") labels.cyclePrefixes = [labels.cyclePrefix, ...labels.cyclePrefixes.filter((p) => p !== labels.cyclePrefix)];
    if (typeof workflows.prSize === "string") workflows.sizeCheck = workflows.prSize;
    if (!Array.isArray(workflows.ci)) workflows.ci = [String(workflows.ci)];
    return base;
}

// .github/aw-factory.json: top-level keys are shared with the workflows; keys
// under "canvas" override them for the canvas only.
export function configFromFile(json) {
    if (!json || typeof json !== "object") return mergeConfig();
    const { canvas, ...shared } = json;
    return mergeConfig({ ...shared, ...(canvas && typeof canvas === "object" ? canvas : {}) });
}

// ---------------------------------------------------------------- contract parsing

function withoutFencedCode(text) {
    const kept = [];
    let fence = null;
    for (const line of text.split(/\r?\n/)) {
        const open = FENCE_RE.exec(line)?.[1];
        if (fence) {
            if (open && open[0] === fence[0] && open.length >= fence.length) fence = null;
        } else if (open) {
            fence = open;
        } else {
            kept.push(line);
        }
    }
    return kept.join("\n");
}

const positiveInt = (value) => {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
};

// The hidden marker is the machine-readable contract on factory issues and PRs.
// Returns null when absent and { invalid, reason } when present but unreadable.
export function parseMarker(body) {
    const match = withoutFencedCode(body ?? "").match(MARKER_RE);
    if (!match) return null;
    let value;
    try {
        value = JSON.parse(match[1]);
    } catch {
        return { invalid: true, reason: "marker is not valid JSON" };
    }
    if (!value || value.v !== 1) return { invalid: true, reason: `unsupported marker version ${value?.v ?? "missing"}` };
    return {
        v: 1,
        cycle: value.cycle == null ? null : String(value.cycle),
        finding: typeof value.finding === "string" ? value.finding : null,
        issue: positiveInt(value.issue),
        route: value.route === "autofix" || value.route === "copilot" ? value.route : null,
        alerts: Array.isArray(value.alerts) ? value.alerts.map(positiveInt).filter(Boolean) : [],
        pr: positiveInt(value.pr),
    };
}

// The structured lines every factory issue body carries (the marker repeats them).
export function issueFields(body) {
    const text = withoutFencedCode(body ?? "");
    // gh-aw's sanitizer rewrites x@y to x(at)y in agent output.
    const line = (name) => new RegExp(`^${name}:\\s*(.+?)\\s*$`, "m").exec(text)?.[1]?.replace(/\(at\)/g, "@") ?? null;
    const route = line("Route");
    return {
        finding: line("Finding")?.split(/\s+/)[0] ?? null,
        route: route === "autofix" || route === "copilot" ? route : null,
        alerts: (line("Alerts") ?? "").split(/[\s,]+/).map((s) => positiveInt(s.replace(/^#/, ""))).filter(Boolean),
        pr: positiveInt(/^#?(\d+)/.exec(line("PR") ?? "")?.[1]),
    };
}

export function cycleFromLabels(labels, prefixes = DEFAULT_CONFIG.labels.cyclePrefixes) {
    for (const name of labelNames(labels)) {
        const prefix = prefixes.find((p) => name?.startsWith(p));
        if (prefix && name.length > prefix.length) return name.slice(prefix.length);
    }
    return null;
}

export function routeFromLabels(labels, prefix = DEFAULT_CONFIG.labels.routePrefix) {
    const name = labelNames(labels).find((n) => n?.startsWith(prefix));
    const route = name?.slice(prefix.length);
    return route === "autofix" || route === "copilot" ? route : null;
}

// secfix/<cycle>-i<issue>-cs<alert>
export function secfixBranch(ref) {
    const m = /^secfix\/(.+)-i(\d+)-cs(\d+)$/.exec(ref ?? "");
    return m ? { cycle: m[1], issue: Number(m[2]), alert: Number(m[3]) } : null;
}

// "Security Fix #12" -> 12
export function fixIssueFromTitle(title) {
    const m = /#(\d+)\b/.exec(title ?? "");
    return m ? Number(m[1]) : null;
}

// "Security Intake (c7)" -> "c7"
export function cycleFromIntakeTitle(title) {
    return /\((c\d+)\)/.exec(title ?? "")?.[1] ?? null;
}

export function kindOf(run, config = DEFAULT_CONFIG) {
    const w = config.workflows;
    const name = run.workflowName;
    if (name === w.intake) return "intake";
    if (name === w.fix || /^Security Fix #\d+/.test(run.displayTitle ?? "")) return "fix";
    if (name === w.agent) return "agent";
    if (name === w.sync) return "sync";
    if (name === w.reset) return "reset";
    if (w.ci.includes(name)) return "ci";
    if (name === w.sizeCheck) return "size";
    return null;
}

// "cs:78" -> code scanning; "dep:npm/lodash@package.json" -> Dependabot.
export function alertSource(finding, route) {
    if (finding?.startsWith("cs:")) return "cs";
    if (finding?.startsWith("dep:")) return "dep";
    return route === "copilot" ? "dep" : "cs";
}

export const alertKey = (source, number) => `${source}:${number}`;

// Code scanning reports security_severity_level; a rule without one falls back to
// its plain severity (error/warning/note), grouped as "other".
export function normalizeSeverity(value) {
    const s = String(value ?? "").toLowerCase();
    if (SEVERITIES.includes(s)) return s;
    if (s === "moderate") return "medium";
    return "other";
}

// ---------------------------------------------------------------- gh-aw records

// Keeps only what the canvas shows from a `gh aw logs --json -v` run record.
// Prompts, agent messages and file paths are dropped on purpose: the repo is public.
export function slimLogsRecord(r) {
    const tus = r.token_usage_summary;
    const tokens = tus ? {
        input: tus.total_input_tokens ?? 0,
        output: tus.total_output_tokens ?? 0,
        cacheRead: tus.total_cache_read_tokens ?? 0,
        cacheWrite: tus.total_cache_write_tokens ?? 0,
        requests: tus.total_requests ?? null,
    } : null;
    return {
        runId: Number(r.run_id),
        workflow: r.workflow_name ?? null,
        engine: r.engine_id ?? null,
        model: r.model ?? null,
        requestedModel: r.requested_model ?? null,
        effort: r.model_effort ?? null,
        conclusion: r.conclusion ?? null,
        failureKind: r.failure_kind ?? null,
        aic: typeof r.aic === "number" ? r.aic : null,
        aicCoverage: r.aic_coverage ?? null,
        tokens,
        turns: r.turns ?? null,
        safeOutputs: (r.safe_outputs ?? []).map((s) => ({
            type: s.type,
            status: s.status ?? null,
            number: s.number ?? s.target?.number ?? null,
            url: s.url ?? null,
            runId: s.metadata?.run_id ? Number(s.metadata.run_id) : null,
        })),
    };
}

// Intake -> fix lineage from the run IDs gh-aw records on dispatch_workflow outputs.
export function dispatchLineage(records) {
    const lineage = {};
    for (const record of Object.values(records ?? {})) {
        for (const s of record?.safeOutputs ?? []) {
            if (s.type === "dispatch_workflow" && s.runId) lineage[s.runId] = record.runId;
        }
    }
    return lineage;
}

// Dispatch lineage (intake run -> fix run) from gh-aw episodes and edges.
export function lineageFromLogs(json) {
    const lineage = {};
    for (const episode of json?.episodes ?? []) {
        for (const hop of episode.explanation?.hops ?? []) {
            if (hop.run_id && hop.caller_run_id) lineage[Number(hop.run_id)] = Number(hop.caller_run_id);
        }
    }
    for (const edge of json?.edges ?? []) {
        const child = edge.target_run_id ?? edge.to_run_id ?? edge.child_run_id;
        const parent = edge.source_run_id ?? edge.from_run_id ?? edge.parent_run_id;
        if (child && parent) lineage[Number(child)] = Number(parent);
    }
    return lineage;
}

// ---------------------------------------------------------------- small helpers

const t = (iso) => (iso ? Date.parse(iso) : NaN);
const span = (from, to) => {
    const a = t(from), b = t(to);
    return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : 0;
};
const sum = (values) => values.reduce((acc, v) => acc + (v ?? 0), 0);
const isActive = (run) => Boolean(run) && run.status !== "completed";
const labelNames = (labels) => (labels ?? []).map((l) => (typeof l === "string" ? l : l?.name));
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const latest = (list) => [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;

function mapGet(map, key, init) {
    if (!map.has(key)) map.set(key, init());
    return map.get(key);
}

function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Whole minutes for a sentence; the board's own clocks keep seconds.
export function plainDuration(ms) {
    const minutes = Math.round(ms / 60_000);
    if (minutes < 1) return "under a minute";
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
    return plural(Math.round(hours / 24), "day");
}

// Every panel reports one of: ok, empty, partial, unavailable, with collection time.
export function panelState(sources, count, partialNotes = []) {
    const list = sources.filter(Boolean);
    const failed = list.filter((s) => !s.ok);
    const at = list.map((s) => s.at).filter(Boolean).sort()[0] ?? null;
    const errors = failed.map((s) => s.error).filter(Boolean);
    if (failed.length && failed.length === list.length) return { status: "unavailable", at, notes: errors };
    const notes = [...errors, ...partialNotes.filter(Boolean)];
    if (notes.length) return { status: "partial", at, notes };
    return { status: count > 0 ? "ok" : "empty", at, notes: [] };
}

// ---------------------------------------------------------------- cycles

// A cycle is one intake run: it starts when that run is created and ends when the
// next one is. Its id is the "c<n>" in the run name, else c<run number>.
export function deriveCycles(runs, config = DEFAULT_CONFIG) {
    const intakes = runs
        .filter((r) => kindOf(r, config) === "intake")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const resets = appliedResets(runs, config);
    return intakes.map((run, i) => ({
        id: cycleFromIntakeTitle(run.displayTitle) ?? (Number.isInteger(run.number) ? `c${run.number}` : null),
        start: run.createdAt,
        end: [intakes[i + 1]?.createdAt, ...resets.filter((at) => at > run.createdAt)].filter(Boolean).sort()[0] ?? null,
        intakeRunId: run.databaseId,
        intakeUrl: run.url,
    }));
}

// A reset run whose title says "dry run" only previews; an applied one that succeeded ends a cycle.
export function isDryRun(run) {
    return /dry.?run/i.test(run?.displayTitle ?? "");
}

function appliedResets(runs, config) {
    return runs.filter((r) => kindOf(r, config) === "reset" && r.status === "completed" && r.conclusion === "success" && !isDryRun(r))
        .map((r) => r.createdAt).sort();
}

export function lastAppliedReset(runs, config = DEFAULT_CONFIG) {
    return appliedResets(runs, config).at(-1) ?? null;
}

// What a dry-run reset would change: Security Factory: Reset logs one "[dry run] <action>" line each.
const RESET_ACTION_KINDS = [
    [/^Cancel /, "runs"],
    [/^Unassign Copilot /, "alerts"],
    [/^Close PR #/, "prs"],
    [/^Delete branch /, "branches"],
    [/^Close issue #/, "issues"],
    [/^Relabel issue #/, "archived"],
    [/^Restore /, "files"],
];
// Only timestamped log lines count; the echoed script source also contains "[dry run]".
const DRY_RUN_LINE = /^\d{4}-\d\d-\d\dT[\d:.]+Z \[dry run\] (.+)$/;
const ANSI_ESCAPE = /\x1b\[[0-9;]*[A-Za-z]/g;

export function parseResetPlan(log) {
    const actions = [];
    for (const line of String(log ?? "").split(/\r?\n/)) {
        const m = DRY_RUN_LINE.exec(line.replace(ANSI_ESCAPE, "").trimEnd());
        if (!m) continue;
        const text = m[1];
        actions.push({ kind: RESET_ACTION_KINDS.find(([re]) => re.test(text))?.[1] ?? "other", text });
    }
    const counts = Object.fromEntries(["runs", "alerts", "prs", "branches", "issues", "archived", "files", "other"].map((k) => [k, actions.filter((a) => a.kind === k).length]));
    return { actions, counts, nothing: actions.length === 0 };
}

export function cycleIndexAt(cycles, iso) {
    for (let i = cycles.length - 1; i >= 0; i--) if (iso >= cycles[i].start) return i;
    return -1;
}

// ---------------------------------------------------------------- usage

// Token, model and AIC numbers come only from gh-aw records; nothing is estimated.
// Only intake is agentic; fixers are GitHub's own Copilot features, billed there.
export function usageOf(run, record, jobs, usageStatus) {
    if (!AGENTIC_KINDS.includes(run.kind)) return null;
    if (isActive(run)) return { state: "running", note: "Reported by gh aw logs after the run completes" };
    const agentJob = jobs?.find((j) => j.name === "agent");
    if (jobs && (!agentJob || agentJob.conclusion === "skipped" || !agentJob.startedAt)) {
        return { state: "no-agent", note: agentJob ? "Agent job skipped: no model was called" : "No agent job ran" };
    }
    if (!record) {
        return usageStatus === "unavailable"
            ? { state: "unavailable", note: "gh aw logs data unavailable" }
            : { state: "pending", note: "Collecting with gh aw logs" };
    }
    const hasTokens = record.tokens && (record.tokens.input + record.tokens.output + record.tokens.cacheRead + record.tokens.cacheWrite) > 0;
    if (!hasTokens && record.aic == null) return { state: "no-agent", note: "No model usage recorded" };
    return {
        state: record.aicCoverage === "partial" ? "partial" : "measured",
        note: record.aicCoverage === "partial" ? "gh aw reports partial AIC coverage" : null,
        aic: record.aic,
        tokens: record.tokens,
        model: record.model,
        requestedModel: record.requestedModel,
        effort: record.effort,
    };
}

const measuredUsage = (u) => u?.state === "measured" || u?.state === "partial";

export function rollupUsage(runs) {
    const total = { aic: 0, tokens: 0, measured: 0, pending: 0, noAgent: 0, unavailable: 0, runs: 0, models: [] };
    const models = new Set();
    for (const run of runs) {
        const u = run.usage;
        if (!u) continue;
        total.runs += 1;
        if (measuredUsage(u)) {
            total.measured += 1;
            total.aic += u.aic ?? 0;
            const t = u.tokens ?? {};
            total.tokens += (t.input ?? 0) + (t.output ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0);
            if (u.model) models.add(u.model);
        } else if (u.state === "no-agent") total.noAgent += 1;
        else if (u.state === "unavailable") total.unavailable += 1;
        else total.pending += 1;
    }
    total.models = [...models];
    return total;
}

// ---------------------------------------------------------------- PRs and checks

function checkName(c) {
    return c.name ?? c.context ?? "check";
}

function checkState(c) {
    if (c.__typename === "StatusContext" || (c.state && !c.status)) {
        const s = (c.state ?? "").toUpperCase();
        if (s === "SUCCESS") return "passed";
        if (s === "PENDING" || s === "EXPECTED") return "running";
        return "failed";
    }
    if (c.status && c.status !== "COMPLETED") return c.status === "IN_PROGRESS" ? "running" : "queued";
    const conclusion = (c.conclusion ?? "").toUpperCase();
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion)) return "passed";
    if (conclusion === "ACTION_REQUIRED") return "approval";
    return "failed";
}

function summarizeChecks(checks) {
    if (!checks.length) return { state: "none", checks: [] };
    const list = checks.map((c) => ({
        name: checkName(c),
        workflow: c.workflowName ?? null,
        state: checkState(c),
        startedAt: c.startedAt ?? null,
        completedAt: c.completedAt ?? null,
        url: c.detailsUrl ?? c.targetUrl ?? null,
    }));
    const states = list.map((c) => c.state);
    const state = states.includes("failed") ? "failed"
        : states.includes("approval") ? "approval"
            : states.some((s) => s === "running" || s === "queued") ? "running" : "passed";
    return { state, checks: list };
}

export function prChecks(pr, config = DEFAULT_CONFIG) {
    const rollup = pr.statusCheckRollup ?? [];
    const size = rollup.filter((c) => checkName(c) === config.workflows.sizeCheck || c.workflowName === config.workflows.sizeCheck);
    const ci = rollup.filter((c) => !size.includes(c) && config.workflows.ci.includes(c.workflowName));
    return { ci: summarizeChecks(ci), size: summarizeChecks(size) };
}

// The gate is CI plus PR size; both are required. Workflow runs held for approval
// (Copilot's pushes) count as approval even when they never reach the rollup.
export function gateOf(ci, size, approvalRuns = []) {
    const states = [ci.state, size.state];
    let state;
    if (states.includes("failed")) state = "failed";
    else if (approvalRuns.length || states.includes("approval")) state = "approval";
    else if (states.some((s) => s === "running" || s === "queued")) state = "running";
    else if (states.every((s) => s === "passed")) state = "passed";
    else if (states.every((s) => s === "none")) state = "none";
    else state = "running";
    return { state, approvalRuns };
}

const hasFactoryBranch = (pr, config) => config.branchPrefixes.some((p) => (pr.headRefName ?? "").startsWith(p));

// A factory PR sits on a factory branch (secfix/ or copilot/) and either carries the
// demo label or is the PR a factory issue names. A branch alone is not provenance.
export function isFactoryPr(pr, config = DEFAULT_CONFIG, linkedPrs = new Set()) {
    if (!hasFactoryBranch(pr, config)) return false;
    return labelNames(pr.labels).includes(config.labels.demo) || linkedPrs.has(pr.number);
}

// The last copilot_work_* timeline event says whether the agent is on the PR now.
export function copilotWorkOf(read) {
    const events = read?.ok ? [...read.value].sort((a, b) => (a.at ?? "").localeCompare(b.at ?? "")) : [];
    if (!events.length) return null;
    const last = events.at(-1);
    return { working: last.event === "copilot_work_started", startedAt: events.find((e) => e.event === "copilot_work_started")?.at ?? null, finishedAt: last.event === "copilot_work_finished" ? last.at : null, sessions: events.filter((e) => e.event === "copilot_work_started").length };
}

// A Copilot PR is authored by the user who assigned the agent; Copilot is an
// assignee. Route comes from the label or the copilot/ head, never the author.
export function shapePr(pr, config, issueByPr, copilotWork) {
    const marker = parseMarker(pr.body);
    const branch = secfixBranch(pr.headRefName);
    let issue = null, issueVia = null;
    if (marker && !marker.invalid && marker.issue) [issue, issueVia] = [marker.issue, "marker"];
    else if (branch) [issue, issueVia] = [branch.issue, "branch"];
    else if (issueByPr?.has(pr.number)) [issue, issueVia] = [issueByPr.get(pr.number), "issue PR line"];
    else if (pr.closingIssuesReferences?.[0]?.number) [issue, issueVia] = [pr.closingIssuesReferences[0].number, "closing reference"];
    const changed = (pr.additions ?? 0) + (pr.deletions ?? 0);
    const checks = prChecks(pr, config);
    const route = routeFromLabels(pr.labels, config.labels.routePrefix)
        ?? ((pr.headRefName ?? "").startsWith("copilot/") ? "copilot" : branch ? "autofix" : null);
    return {
        number: pr.number,
        title: pr.title,
        url: pr.url,
        state: pr.state,
        draft: pr.isDraft === true,
        // Copilot keeps "[WIP]" in its PR title while it is still working.
        working: /^\[WIP\]/i.test(pr.title ?? ""),
        copilot: route === "copilot" ? copilotWorkOf(copilotWork?.[pr.number]) : null,
        author: pr.author?.login ?? null,
        assignees: (pr.assignees ?? []).map((a) => a.login).filter(Boolean),
        head: pr.headRefName,
        route,
        issue,
        issueVia,
        additions: pr.additions ?? 0,
        deletions: pr.deletions ?? 0,
        changed,
        budget: config.lineBudget,
        overBudget: changed > config.lineBudget,
        autoMerge: pr.autoMergeRequest ? true : false,
        createdAt: pr.createdAt,
        mergedAt: pr.mergedAt ?? null,
        closedAt: pr.closedAt ?? null,
        ci: checks.ci,
        size: checks.size,
    };
}

// ---------------------------------------------------------------- runs

function shapeJobs(jobs, now) {
    return (jobs ?? []).map((j) => ({
        id: j.id,
        name: j.name,
        status: j.status,
        conclusion: j.conclusion ?? null,
        startedAt: j.startedAt ?? null,
        completedAt: j.completedAt ?? null,
        durationMs: j.startedAt ? span(j.startedAt, j.completedAt ?? now) : 0,
        url: j.url ?? null,
        steps: (j.steps ?? []).map((s) => ({
            number: s.number,
            name: s.name,
            status: s.status,
            conclusion: s.conclusion ?? null,
            startedAt: s.startedAt ?? null,
            completedAt: s.completedAt ?? null,
            durationMs: s.startedAt ? span(s.startedAt, s.completedAt ?? now) : 0,
        })),
    }));
}

// action_required means the run waits for approval: a human gate, not a failure.
function andonFor(run, jobs, annotations) {
    if (run.status !== "completed" || ["success", "skipped", "cancelled", "neutral", "action_required"].includes(run.conclusion)) return null;
    const failedJobs = jobs.filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out");
    const messages = [];
    for (const job of failedJobs) {
        for (const a of annotations?.[job.id]?.value ?? []) {
            if (a.level === "failure" || a.level === "warning") messages.push({ job: job.name, text: a.message, generic: GENERIC_ANNOTATION.test(a.message ?? "") });
        }
    }
    const chosen = messages.find((m) => !m.generic) ?? messages[0];
    const failedStep = failedJobs.flatMap((j) => j.steps.filter((s) => s.conclusion === "failure").map((s) => `${j.name} › ${s.name}`))[0] ?? null;
    return {
        text: chosen?.text ?? `Run ${run.conclusion ?? "failed"}${failedStep ? ` at ${failedStep}` : ""}`,
        step: failedStep,
        source: chosen ? "GitHub annotation" : "Actions job status",
        url: run.url,
        runId: run.id,
    };
}

function currentStep(jobs) {
    const job = jobs.find((j) => j.status === "in_progress");
    if (!job) return null;
    const step = job.steps.find((s) => s.status === "in_progress");
    return { job: job.name, step: step?.name ?? null };
}

function shapeRun(run, ctx) {
    const kind = kindOf(run, ctx.config);
    const jobsSource = ctx.raw.jobs?.[run.databaseId];
    const jobs = shapeJobs(jobsSource?.value, ctx.now);
    const record = ctx.raw.usage?.records?.[run.databaseId] ?? null;
    const firstJobStart = jobs.map((j) => j.startedAt).filter(Boolean).sort()[0] ?? null;
    const end = run.status === "completed" ? run.updatedAt : null;
    let issue = null, issueVia = null;
    if (kind === "fix") {
        issue = fixIssueFromTitle(run.displayTitle);
        if (issue) issueVia = "run title";
    } else if (["agent", "ci", "size"].includes(kind)) {
        const pr = ctx.prByHead?.get(run.headBranch);
        if (pr?.issue) [issue, issueVia] = [pr.issue, "PR branch"];
    }
    const shaped = {
        id: run.databaseId,
        kind,
        workflow: run.workflowName,
        title: run.displayTitle,
        status: run.status,
        conclusion: run.conclusion ?? null,
        url: run.url,
        event: run.event ?? null,
        headBranch: run.headBranch ?? null,
        createdAt: run.createdAt,
        startedAt: firstJobStart ?? run.startedAt ?? null,
        endedAt: end,
        waitMs: span(run.createdAt, firstJobStart ?? (isActive(run) ? ctx.now : run.startedAt)),
        activeMs: sum(jobs.map((j) => j.durationMs)),
        durationMs: span(run.createdAt, end ?? ctx.now),
        jobsState: jobsSource ? (jobsSource.ok ? "ok" : "unavailable") : "not-collected",
        jobs,
        current: currentStep(jobs),
        issue,
        issueVia,
        dispatchedBy: ctx.raw.usage?.lineage?.[run.databaseId] ?? ctx.dispatched?.[run.databaseId] ?? null,
        safeOutputs: record?.safeOutputs ?? null,
        approval: run.conclusion === "action_required" || run.status === "action_required",
    };
    // A run whose record never arrived after every retry is unavailable, not still collecting.
    const usageStatus = ctx.raw.usage?.exhausted?.includes(run.databaseId) ? "unavailable" : ctx.raw.usage?.status;
    shaped.usage = usageOf(shaped, record, jobsSource?.ok ? jobsSource.value : null, usageStatus);
    shaped.andon = andonFor(shaped, jobs, ctx.raw.annotations);
    if (kind === "intake") shaped.outcome = intakeOutcome(shaped);
    return shaped;
}

// Intake skips alerts that already have issues; that is a normal result, not an error.
export function intakeOutcome(run) {
    if (isActive(run)) return { state: "running", text: run.current ? `Running: ${JOB_LABEL[run.current.job] ?? run.current.job}` : "Waiting for runner" };
    const outputs = run.safeOutputs ?? [];
    const created = outputs.filter((s) => s.type === "create_issue" && s.status === "success").length;
    const dispatched = outputs.filter((s) => s.type === "dispatch_workflow" && s.status === "success").length;
    if (created) return { state: "success", text: `Filed ${plural(created, "issue")}${dispatched ? `, dispatched ${plural(dispatched, "fix", "fixes")}` : ""}` };
    if (run.conclusion === "success" && outputs.some((s) => s.type === "noop")) return { state: "skipped", text: "Nothing new qualified" };
    if (run.conclusion === "success") return { state: "success", text: "Completed" };
    return { state: "failed", text: `Run ${run.conclusion ?? "failed"}` };
}

// Highest number of fixers working at the same moment (the parallelism proof).
export function peakConcurrency(runs, now) {
    const events = [];
    for (const run of runs) {
        if (!run.startedAt) continue;
        events.push([t(run.startedAt), 1], [t(run.endedAt ?? now), -1]);
    }
    events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let current = 0, peak = 0, at = null;
    for (const [time, delta] of events) {
        current += delta;
        if (current > peak) { peak = current; at = new Date(time).toISOString(); }
    }
    return { peak, at };
}

// ---------------------------------------------------------------- alerts

function shapeAlertList(source) {
    if (!source) return { status: "off", total: 0, bySeverity: {} };
    if (!source.ok) return { status: "unavailable", error: source.error ?? null, total: 0, bySeverity: {} };
    const bySeverity = {};
    for (const a of source.value ?? []) {
        const s = normalizeSeverity(a.severity);
        bySeverity[s] = (bySeverity[s] ?? 0) + 1;
    }
    return { status: "ok", total: (source.value ?? []).length, bySeverity, at: source.at };
}

function alertDetail(source, number, ctx) {
    const key = alertKey(source, number);
    const read = ctx.raw.alertStates?.[key];
    const fromList = ctx.openAlerts.get(key);
    const v = read?.ok ? read.value : null;
    const state = v?.state ?? (fromList ? "open" : null);
    return {
        key,
        source,
        sourceName: SOURCE_NAME[source],
        number,
        severity: normalizeSeverity(v?.severity ?? fromList?.severity),
        state: state ?? "unknown",
        fixed: CLOSED_ALERT_STATES.includes(state),
        fixedAt: v?.fixedAt ?? null,
        rule: v?.rule ?? fromList?.rule ?? null,
        url: v?.url ?? `https://github.com/${ctx.raw.repo}/security/${source === "cs" ? "code-scanning" : "dependabot"}/${number}`,
    };
}

// ---------------------------------------------------------------- items

export const STAGE_TEXT = {
    queued: "Queued",
    fixing: "Fixing",
    blocked: "Blocked",
    approval: "Approve workflows",
    draft: "Mark ready for review",
    gate: "In gate",
    "gate-failed": "Gate failed",
    merged: "Merged, awaiting rescan",
    fixed: "Alert fixed",
};

export function stageOf(item) {
    if (item.alerts.length && item.alerts.every((a) => a.fixed)) return "fixed";
    const pr = item.pr;
    if (pr?.state === "MERGED") return "merged";
    if (item.blockedLabel || pr?.state === "CLOSED") return "blocked";
    if (pr?.state === "OPEN") {
        // The timeline, when read, beats the [WIP] title Copilot may leave behind.
        const working = isActive(item.agentRun) || (pr.copilot ? pr.copilot.working : pr.working);
        if (working) return "fixing";
        if (pr.gate.state === "approval") return "approval";
        if (pr.draft) return "draft";
        if (pr.gate.state === "failed") return "gate-failed";
        return "gate";
    }
    if (isActive(item.fixRun) || isActive(item.agentRun)) return "fixing";
    return "queued";
}

// Why an item stopped, from the newest comment that says so, else the failed run.
function blockedReason(issue, fixRun) {
    const comments = [...(issue.comments ?? [])].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
    const said = comments.map((c) => c.body ?? "").find((b) => /block|no autofix|could not|failed|unable/i.test(b));
    if (said) return said.replace(/[*_`>#]/g, "").split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.replace(/^blocked:\s*/i, "").slice(0, 140) ?? null;
    return fixRun?.andon?.text ?? null;
}

function shapeItem(issue, ctx) {
    const { config } = ctx;
    const marker = parseMarker(issue.body);
    const m = marker && !marker.invalid ? marker : null;
    const fields = issueFields(issue.body);
    const finding = m?.finding ?? fields.finding;
    const route = m?.route ?? fields.route ?? routeFromLabels(issue.labels, config.labels.routePrefix);
    const source = alertSource(finding, route);
    const alertNumbers = m?.alerts?.length ? m.alerts : fields.alerts.length ? fields.alerts : finding?.startsWith("cs:") ? [positiveInt(finding.slice(3))].filter(Boolean) : [];
    const alerts = alertNumbers.map((n) => alertDetail(source, n, ctx));
    const fixRuns = ctx.runsByIssue.get(issue.number)?.filter((r) => r.kind === "fix") ?? [];
    const pr = latest(ctx.prsByIssue.get(issue.number) ?? []);
    const agentRuns = pr ? ctx.runsByHead.get(pr.head)?.filter((r) => r.kind === "agent") ?? [] : [];
    const gateRuns = pr ? ctx.runsByHead.get(pr.head)?.filter((r) => r.kind === "ci" || r.kind === "size") ?? [] : [];
    if (pr) {
        // Only the newest run per workflow decides; an approved rerun replaces the held one.
        const newest = new Map();
        for (const r of [...gateRuns].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) if (!newest.has(r.workflow)) newest.set(r.workflow, r);
        const held = [...newest.values()].filter((r) => r.approval).map((r) => ({ id: r.id, url: r.url, workflow: r.workflow }));
        pr.gate = gateOf(pr.ci, pr.size, pr.state === "OPEN" ? held : []);
    }
    const item = {
        number: issue.number,
        title: issue.title.replace(/^\[security\]\s*/i, ""),
        url: issue.url,
        state: issue.state,
        createdAt: issue.createdAt,
        closedAt: issue.closedAt ?? null,
        cycleId: m?.cycle ?? cycleFromLabels(issue.labels, config.labels.cyclePrefixes),
        route,
        finding,
        source,
        alerts,
        labels: labelNames(issue.labels),
        blockedLabel: labelNames(issue.labels).includes(config.labels.blocked),
        fixRun: latest(fixRuns),
        fixRuns: fixRuns.length,
        agentRun: latest(agentRuns),
        pr,
        marker: m ? "ok" : marker?.invalid ? "invalid" : "missing",
    };
    item.stage = stageOf(item);
    item.stageText = STAGE_TEXT[item.stage];
    item.severity = SEVERITIES.find((s) => alerts.some((a) => a.severity === s)) ?? (alerts.length ? "other" : null);
    item.blockedReason = item.stage === "blocked" ? (pr?.state === "CLOSED" ? `PR #${pr.number} closed without merging` : blockedReason(issue, item.fixRun) ?? `labeled ${config.labels.blocked}`) : null;
    item.fixedAt = item.stage === "fixed" ? alerts.map((a) => a.fixedAt).filter(Boolean).sort().at(-1) ?? null : null;
    item.prOpenedAt = pr?.createdAt ?? null;
    item.mergedAt = pr?.mergedAt ?? null;
    item.leadTimeMs = item.fixedAt ? span(item.createdAt, item.fixedAt) : null;
    item.elapsedMs = span(item.createdAt, item.fixedAt ?? item.mergedAt ?? ctx.now);
    item.fixer = fixerOf(item);
    return item;
}

// One line for "who is fixing it, and how is that going".
function fixerOf(item) {
    const name = item.route === "copilot" ? "Copilot cloud agent" : "Copilot Autofix";
    const run = item.agentRun ?? item.fixRun;
    let text;
    if (item.stage === "blocked") text = item.blockedReason;
    else if (isActive(item.agentRun)) text = "Agent working";
    else if (item.pr?.copilot ? item.pr.copilot.working : item.pr?.working) text = "Agent working on the draft";
    else if (isActive(item.fixRun)) text = item.fixRun.status === "in_progress" ? (item.route === "copilot" ? "Assigning agent" : "Generating fix") : "Waiting for runner";
    else if (item.pr?.draft && item.route === "copilot") text = `Agent done: draft PR #${item.pr.number}`;
    else if (item.pr) text = `Opened PR #${item.pr.number}`;
    else if (item.fixRun) text = item.fixRun.andon ? item.fixRun.andon.text : "No PR yet";
    else text = "Not started";
    return { name, text, runId: run?.id ?? null, url: run?.url ?? null, active: isActive(item.fixRun) || isActive(item.agentRun) || Boolean(item.pr?.copilot ? item.pr.copilot.working : item.pr?.working) };
}

// ---------------------------------------------------------------- needs you

// Every entry is something only a person can do, with a link to do it.
export function needsOf(items, cycleRuns) {
    const needs = [];
    for (const item of items) {
        const pr = item.pr;
        if (item.stage === "approval") {
            const run = pr.gate.approvalRuns[0];
            needs.push({ kind: "approval", text: `#${pr.number} Copilot PR: approve workflow runs`, url: run?.url ?? `${pr.url}/checks`, open: `pr:${pr.number}`, number: pr.number });
        } else if (item.stage === "draft") {
            needs.push({ kind: "ready", text: `#${pr.number} Copilot draft done: mark ready for review`, url: pr.url, open: `pr:${pr.number}`, number: pr.number });
        } else if (item.stage === "blocked") {
            needs.push({ kind: "blocked", text: `#${item.number} blocked: ${item.blockedReason}`, url: item.url, open: `item:${item.number}`, number: item.number });
        } else if (item.stage === "gate-failed") {
            const failed = [...pr.ci.checks, ...pr.size.checks].find((c) => c.state === "failed");
            needs.push({ kind: "failing", text: `#${pr.number} ${failed?.name ?? "check"} failing`, url: failed?.url ?? `${pr.url}/checks`, open: `pr:${pr.number}`, number: pr.number });
        }
    }
    // A failed intake or sync run, unless a later run of the same kind succeeded.
    for (const kind of ["intake", "sync"]) {
        const run = latest(cycleRuns.filter((r) => r.kind === kind && !isActive(r)));
        if (run?.andon) needs.push({ kind: "run", text: `${run.workflow} run failed`, url: run.url, open: `run:${run.id}`, number: run.id });
    }
    // A fix run that failed without blocking its issue would leave the item stuck.
    for (const item of items.filter((i) => i.stage === "queued" && i.fixRun?.andon && !isActive(i.fixRun))) {
        needs.push({ kind: "run", text: `#${item.number} fix run failed`, url: item.fixRun.url, open: `run:${item.fixRun.id}`, number: item.number });
    }
    return needs;
}

// ---------------------------------------------------------------- stations

function station(id, name, extra) {
    return { id, name, wip: 0, status: "idle", statusText: "Idle", detail: null, andons: [], ...extra };
}

function buildStations({ alerts, intakeRuns, items, fixerRuns, config }) {
    const count = (stage) => items.filter((i) => i.stage === stage).length;
    const stations = [];
    const openTotal = alerts.open.codeScanning.total + alerts.open.dependabot.total;
    stations.push(station("alerts", "Alerts", {
        wip: openTotal,
        status: alerts.panel.status === "unavailable" ? "stopped" : openTotal ? "waiting" : "done",
        statusText: alerts.panel.status === "unavailable" ? "Alerts unavailable" : `${openTotal} open`,
        detail: `${alerts.open.codeScanning.total} CodeQL · ${alerts.open.dependabot.total} Dependabot`,
    }));

    const intake = latest(intakeRuns);
    stations.push(station("intake", "Intake", {
        wip: intakeRuns.filter(isActive).length,
        status: !intake ? "idle" : isActive(intake) ? "active" : intake.andon ? "stopped" : "done",
        statusText: !intake ? "No intake run yet" : intake.outcome?.text ?? "Completed",
        detail: "gh-aw agent triages",
        runId: intake?.id ?? null,
    }));

    const activeFixers = fixerRuns.filter(isActive);
    const routes = { autofix: items.filter((i) => i.route === "autofix").length, copilot: items.filter((i) => i.route === "copilot").length };
    const fixing = items.filter((i) => i.stage === "fixing").length;
    const blocked = count("blocked");
    stations.push(station("fix", "Fix", {
        wip: fixing,
        status: fixing ? "active" : blocked ? "stopped" : count("queued") ? "waiting" : items.length ? "done" : "idle",
        statusText: fixing ? `${fixing} fixing` : blocked ? `${blocked} blocked` : count("queued") ? `${count("queued")} queued` : items.length ? "All fixes handed off" : "Nothing to fix",
        detail: `WIP ${activeFixers.length}/${config.wipLimit}`,
        routes,
        andons: items.filter((i) => i.stage === "blocked").map((i) => ({ text: `#${i.number} ${i.blockedReason}`, url: i.url })),
    }));

    const gate = items.filter((i) => i.pr?.state === "OPEN");
    const running = gate.filter((i) => i.stage === "gate");
    const failing = count("gate-failed");
    const human = count("approval") + count("draft");
    stations.push(station("gate", "Gate", {
        wip: gate.length,
        status: failing ? "stopped" : human ? "waiting" : running.length ? "active" : items.some((i) => i.pr) ? "done" : "idle",
        statusText: failing ? `${failing} failing` : human ? `${human} waiting on you` : running.length ? `${running.length} checking` : items.some((i) => i.pr) ? "Nothing in the gate" : "No PRs yet",
        detail: `${config.workflows.ci.join(", ")} · ${config.workflows.sizeCheck}`,
    }));

    const merged = items.filter((i) => i.pr?.state === "MERGED").length;
    stations.push(station("merged", "Merged", {
        wip: merged,
        status: merged ? "done" : "idle",
        statusText: merged ? `${merged} merged` : "Nothing merged yet",
        detail: config.autoMerge ? "Auto-merge (squash) when green" : "A person merges",
    }));

    const cycleAlerts = alerts.cycle.total;
    stations.push(station("fixed", "Alert fixed", {
        wip: alerts.cycle.fixed,
        status: count("merged") ? "waiting" : alerts.cycle.fixed ? "done" : "idle",
        statusText: cycleAlerts ? `${alerts.cycle.fixed} of ${cycleAlerts} fixed` : "No alerts in work",
        detail: count("merged") ? `${count("merged")} waiting for rescan` : "Alert state flips to fixed",
    }));
    return stations;
}

// ---------------------------------------------------------------- narrative and summary

const issueList = (numbers) => numbers.map((n) => `#${n}`).join(", ");

export function narrativeOf({ intakeRuns, items, config }) {
    const now = [];
    const intake = intakeRuns.filter(isActive)[0];
    if (intake) now.push({ text: intake.status === "in_progress" ? "Intake triaging alerts" : "Intake waiting for a runner", open: `run:${intake.id}` });
    const fixing = items.filter((i) => i.stage === "fixing");
    const byRoute = (r) => fixing.filter((i) => i.route === r).map((i) => i.number);
    if (byRoute("autofix").length) now.push({ text: `Autofix on ${issueList(byRoute("autofix"))}`, open: "station:fix" });
    if (byRoute("copilot").length) now.push({ text: `Copilot agent on ${issueList(byRoute("copilot"))}`, open: "station:fix" });
    const gate = items.filter((i) => i.stage === "gate");
    if (gate.length) now.push({ text: `Gate checking ${issueList(gate.map((i) => i.pr.number))}`, open: "station:gate" });
    const rescan = items.filter((i) => i.stage === "merged");
    if (rescan.length) now.push({ text: `Waiting for alert rescan on ${issueList(rescan.map((i) => i.pr.number))}`, open: "station:fixed" });

    let next = null;
    if (intake) next = `Intake files up to ${config.wip.autofix + config.wip.copilot} issues and dispatches one fix each`;
    else if (fixing.length) next = "Each fixer opens one PR; the gate runs CI and the PR size check";
    else if (gate.length) next = config.autoMerge ? "Green PRs auto-merge (squash)" : "A person reviews and merges green PRs";
    else if (rescan.length) next = "The alert closes as fixed once code scanning reanalyzes main";
    else if (!items.length) next = "Run intake to start a cycle";
    if (!now.length) now.push({ text: "Nothing running", open: null });
    return { now, next };
}

// One plain-language headline and four figures for a viewer who is not an engineer.
export function summaryOf({ cycle, items, needs, usage, alerts, resetAt }) {
    const label = cycle?.id ? `Cycle ${cycle.id}` : "This cycle";
    const prs = items.filter((i) => i.pr).length;
    const merged = items.filter((i) => i.pr?.state === "MERGED").length;
    const fixedAlerts = alerts.cycle.fixed;
    const triaged = alerts.cycle.total;
    const lastDone = items.map((i) => i.fixedAt ?? i.mergedAt).filter(Boolean).sort().at(-1);
    const elapsed = cycle?.start && lastDone ? span(cycle.start, lastDone) : null;
    let headline;
    if (!cycle) {
        const open = alerts.open.codeScanning.total + alerts.open.dependabot.total;
        headline = `${resetAt ? "Ready for a new cycle" : "No cycle yet"}: ${plural(open, "open alert")} waiting for intake.`;
    } else if (!items.length) headline = `${label}: intake filed no issues yet.`;
    else {
        headline = `${label}: ${plural(triaged, "alert")} triaged into ${plural(items.length, "issue")}`;
        headline += prs ? `, ${plural(prs, "PR")} opened` : ", no PRs yet";
        headline += merged ? `; ${merged} merged and ${plural(fixedAlerts, "alert")} fixed${elapsed != null ? ` in ${plainDuration(elapsed)}` : ""}.` : ".";
    }
    if (needs.length) headline += ` ${needs.length} need${needs.length === 1 ? "s" : ""} you.`;

    let costStatus, costNote = null;
    const unmeasured = usage.pending + usage.unavailable;
    if (usage.measured) {
        costStatus = "measured";
        if (unmeasured) costNote = `${plural(unmeasured, "run")} not measured yet`;
    } else if (!usage.runs) [costStatus, costNote] = ["no-runs", "No intake run this cycle"];
    else if (usage.unavailable) [costStatus, costNote] = ["unavailable", "gh aw logs data unavailable"];
    else if (usage.pending) [costStatus, costNote] = ["pending", "Collecting from gh aw logs"];
    else [costStatus, costNote] = ["no-model", "No model was called this cycle"];

    return {
        headline,
        delivered: { merged, prs, fixedAlerts, triaged },
        inProgress: {
            fixing: items.filter((i) => i.stage === "fixing").map((i) => i.number),
            inGate: items.filter((i) => i.stage === "gate").map((i) => i.number),
            rescan: items.filter((i) => i.stage === "merged").map((i) => i.number),
        },
        needsYou: { count: needs.length, entries: needs },
        cost: { status: costStatus, aic: usage.measured ? usage.aic : null, perFixedAlert: usage.measured && fixedAlerts ? usage.aic / fixedAlerts : null, note: costNote, scope: "Intake (gh-aw)" },
    };
}

// The header's one-word state, in priority order. It must never overclaim:
// "delivered" needs every alert in the cycle fixed.
export function overallOf({ errors, intakeRuns, items, needs, resetAt }) {
    if (errors.length >= 3) return { overall: "unavailable", overallNote: "Issues, PRs and runs could not be loaded" };
    const working = intakeRuns.some(isActive) || items.some((i) => i.stage === "fixing" || i.stage === "gate");
    const needsNote = needs.length ? ` · ${plural(needs.length, "item")} need${needs.length === 1 ? "s" : ""} you` : "";
    if (working) return { overall: "working", overallNote: `Fixes in flight${needsNote}` };
    if (needs.length) return { overall: "needs-you", overallNote: `${needs[0].text}${needs.length > 1 ? ` (+${needs.length - 1} more)` : ""}` };
    if (items.some((i) => i.stage === "merged")) return { overall: "rescan", overallNote: "Merged; waiting for code scanning to mark alerts fixed" };
    if (items.length && items.every((i) => i.stage === "fixed")) return { overall: "delivered", overallNote: "Every alert in this cycle is fixed" };
    if (items.length) return { overall: "idle", overallNote: "Nothing running" };
    return { overall: "idle", overallNote: resetAt ? "Reset; waiting for the next intake run" : "Waiting for the first intake run" };
}

// ---------------------------------------------------------------- policy

// Minimal reader for gh-aw workflow frontmatter: nested maps of scalars. Lists
// and block scalars are skipped; the canvas only needs models, timeouts and limits.
export function parseFrontmatter(text) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text ?? "");
    if (!match) return null;
    const root = {};
    const stack = [{ indent: -1, node: root }];
    let skipDeeperThan = null;
    for (const raw of match[1].split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const indent = raw.length - raw.trimStart().length;
        if (skipDeeperThan != null) {
            if (indent > skipDeeperThan) continue;
            skipDeeperThan = null;
        }
        while (stack.length > 1 && indent <= stack.at(-1).indent) stack.pop();
        if (line.startsWith("-")) { skipDeeperThan = indent; continue; }
        const m = /^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/.exec(line);
        if (!m) continue;
        const [, key, value] = m;
        const parent = stack.at(-1).node;
        if (value == null || value === "") {
            parent[key] = {};
            stack.push({ indent, node: parent[key] });
        } else if (/^[|>][-+]?$/.test(value)) {
            skipDeeperThan = indent;
        } else parent[key] = yamlScalar(value);
    }
    return root;
}

function yamlScalar(value) {
    const s = value.trim();
    if (/^"[^"]*"$|^'[^']*'$/.test(s)) return s.slice(1, -1);
    const bare = s.replace(/\s+#.*$/, "");
    if (/^-?\d+(\.\d+)?$/.test(bare)) return Number(bare);
    if (bare === "true" || bare === "false") return bare === "true";
    if (bare === "null" || bare === "~") return null;
    return bare;
}

// gh-aw AI Credits caps: a number or a "500K"/"2M" string; negative turns the cap off.
export function parseCredits(value) {
    if (value == null || value === "") return null;
    const raw = String(value).trim();
    const m = /^(-?\d+(?:\.\d+)?)\s*([KkMm])?$/.exec(raw);
    if (!m) return { value: null, raw, invalid: true };
    const n = Number(m[1]) * ({ k: 1e3, m: 1e6 }[m[2]?.toLowerCase()] ?? 1);
    return n < 0 ? { value: null, disabled: true, raw } : { value: n, raw };
}

// "How the work is done": the intake's frontmatter plus the canvas config.
export function policyOf(source, config, runs) {
    const base = { wipLimit: config.wipLimit, wip: config.wip, lineBudget: config.lineBudget, autoMerge: config.autoMerge };
    const file = source?.ok ? source.value?.intake : null;
    if (!file) return { status: "unavailable", notes: [source?.error ?? "Intake workflow source not found"], ...base, intake: null };
    const fm = file.text ? parseFrontmatter(file.text) : null;
    if (!fm) return { status: "partial", notes: [file.error ?? "no frontmatter found"], ...base, intake: { path: file.path, url: file.url } };
    const engine = fm.engine && typeof fm.engine === "object" ? fm.engine : { id: fm.engine ?? null };
    const outputs = fm["safe-outputs"] ?? {};
    return {
        status: "ok",
        notes: [],
        ...base,
        intake: {
            path: file.path,
            url: file.url,
            engine: engine.id ?? null,
            model: fm.model ?? engine.model ?? null,
            observedModels: [...new Set(runs.filter((r) => r.kind === "intake" && measuredUsage(r.usage)).map((r) => r.usage.model).filter(Boolean))],
            timeoutMinutes: fm["timeout-minutes"] ?? null,
            maxIssues: outputs["create-issue"]?.max ?? null,
            maxDispatch: outputs["dispatch-workflow"]?.max ?? null,
            maxAiCredits: parseCredits(fm["max-ai-credits"]),
        },
    };
}

// ---------------------------------------------------------------- lanes

function laneOf(run, item) {
    const segments = [];
    const firstStart = run.jobs.map((j) => j.startedAt).filter(Boolean).sort()[0];
    // A null end means "still running": the page extends it to its own clock between refreshes.
    segments.push({ kind: "wait", label: "Waiting for runner", start: run.createdAt, end: firstStart ?? (isActive(run) ? null : run.endedAt ?? run.createdAt) });
    for (const job of run.jobs) {
        if (!job.startedAt || job.conclusion === "skipped") continue;
        segments.push({ kind: "job", label: job.name, start: job.startedAt, end: job.completedAt ?? null, conclusion: job.conclusion });
    }
    // With no job detail, one bar for the whole run.
    if (segments.length === 1 && run.startedAt && firstStart == null && !isActive(run)) segments.push({ kind: "job", label: run.workflow, start: run.startedAt, end: run.endedAt, conclusion: run.conclusion });
    let statusText;
    if (run.status === "completed") statusText = run.conclusion === "success" ? "Succeeded" : run.conclusion === "cancelled" ? "Cancelled" : `Failed (${run.conclusion ?? "unknown"})`;
    else if (run.current) statusText = `Running: ${run.current.step ?? run.current.job}`;
    else statusText = run.status === "in_progress" ? "Running" : "Waiting for runner";
    return {
        runId: run.id,
        kind: run.kind,
        route: item?.route ?? (run.kind === "agent" ? "copilot" : null),
        issue: run.issue,
        label: run.kind === "agent" ? "Copilot cloud agent" : item?.route === "copilot" ? "Fix: assign Copilot" : "Fix: Copilot Autofix",
        url: run.url,
        status: run.status,
        conclusion: run.conclusion,
        statusText,
        createdAt: run.createdAt,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        segments,
        andon: run.andon,
    };
}

// ---------------------------------------------------------------- state

export function buildState(raw, options = {}) {
    const config = raw.config ?? mergeConfig();
    const now = options.now ?? raw.now ?? raw.fetchedAt;
    const rawRuns = raw.runs?.value ?? [];
    const rawIssues = (raw.issues?.value ?? []).filter((i) => labelNames(i.labels).includes(config.labels.demo));

    // The issue owns the link to a Copilot PR (its "PR:" line or marker pr).
    const issueByPr = new Map();
    for (const issue of rawIssues) {
        const m = parseMarker(issue.body);
        const pr = (m && !m.invalid ? m.pr : null) ?? issueFields(issue.body).pr;
        if (pr) issueByPr.set(pr, issue.number);
    }
    const prs = (raw.prs?.value ?? []).filter((p) => isFactoryPr(p, config, new Set(issueByPr.keys()))).map((p) => shapePr(p, config, issueByPr, raw.copilotWork));
    const prByHead = new Map(prs.map((p) => [p.head, p]));
    const prsByIssue = new Map();
    for (const pr of prs) if (pr.issue) mapGet(prsByIssue, pr.issue, () => []).push(pr);

    const ctx = { raw, config, now, prByHead, dispatched: dispatchLineage(raw.usage?.records) };
    const allRuns = rawRuns.map((r) => shapeRun(r, ctx)).filter((r) => r.kind);
    const runsByIssue = new Map();
    const runsByHead = new Map();
    for (const run of allRuns) {
        if (run.issue) mapGet(runsByIssue, run.issue, () => []).push(run);
        if (run.headBranch) mapGet(runsByHead, run.headBranch, () => []).push(run);
    }

    const cycles = deriveCycles(rawRuns, config);
    // An applied reset closes the cycle it ran in: the canvas is idle until the next intake.
    const resetAt = lastAppliedReset(rawRuns, config);
    const current = cycles.at(-1) && !(resetAt && resetAt > cycles.at(-1).start) ? cycles.at(-1) : null;
    const inCurrent = (iso) => current && cycleIndexAt(cycles, iso) === cycles.length - 1;
    // An item belongs to the cycle its marker or label names; else the one it was filed in.
    const itemCycle = (issue) => {
        const m = parseMarker(issue.body);
        return (m && !m.invalid ? m.cycle : null) ?? cycleFromLabels(issue.labels, config.labels.cyclePrefixes);
    };
    const inCycle = (issue) => {
        const id = itemCycle(issue);
        return current?.id && id ? id === current.id : inCurrent(issue.createdAt);
    };

    const openAlerts = new Map();
    for (const [source, list] of [["cs", raw.alerts?.codeScanning], ["dep", raw.alerts?.dependabot]]) {
        for (const a of list?.ok ? list.value ?? [] : []) openAlerts.set(alertKey(source, a.number), a);
    }
    Object.assign(ctx, { runsByIssue, runsByHead, prsByIssue, openAlerts });
    const items = rawIssues.filter(inCycle).map((i) => shapeItem(i, ctx)).sort((a, b) => a.number - b.number);
    const itemIssues = new Set(items.map((i) => i.number));
    const cycleRuns = allRuns.filter((r) => (r.issue && itemIssues.has(r.issue)) || (!r.issue && inCurrent(r.createdAt)))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const intakeRuns = cycleRuns.filter((r) => r.kind === "intake");
    const fixerRuns = cycleRuns.filter((r) => FIXER_KINDS.includes(r.kind));

    const cycleAlerts = items.flatMap((i) => i.alerts.map((a) => ({ ...a, issue: i.number, route: i.route })));
    const alertSources = [raw.alerts?.codeScanning, raw.alerts?.dependabot].filter(Boolean);
    const alerts = {
        open: {
            codeScanning: config.alerts.codeScanning ? shapeAlertList(raw.alerts?.codeScanning) : shapeAlertList(null),
            dependabot: config.alerts.dependabot ? shapeAlertList(raw.alerts?.dependabot) : shapeAlertList(null),
        },
        cycle: {
            total: cycleAlerts.length,
            fixed: cycleAlerts.filter((a) => a.fixed).length,
            open: cycleAlerts.filter((a) => a.state === "open").length,
            list: cycleAlerts,
        },
        panel: panelState(alertSources, alertSources.length ? 1 : 0, Object.values(raw.alertStates ?? {}).filter((s) => !s.ok).length ? ["Some alert states could not be read"] : []),
    };

    const needs = needsOf(items, cycleRuns);
    const usage = rollupUsage(intakeRuns);
    const policy = policyOf(raw.policy, config, intakeRuns);
    const stations = buildStations({ alerts, intakeRuns, items, fixerRuns, config });
    const narrative = narrativeOf({ intakeRuns, items, config });
    const errors = [raw.issues, raw.prs, raw.runs].filter((s) => s && !s.ok).map((s) => s.error);
    const { overall, overallNote } = overallOf({ errors, intakeRuns, items, needs, resetAt });
    const itemByIssue = new Map(items.map((i) => [i.number, i]));
    const laneRuns = [...fixerRuns].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const activeFixers = fixerRuns.filter(isActive);
    const leadTimes = items.map((i) => i.leadTimeMs).filter((v) => v != null);

    const history = (current ? cycles.slice(0, -1) : cycles).map((cycle) => {
        const its = rawIssues.filter((i) => (itemCycle(i) ?? cycles[cycleIndexAt(cycles, i.createdAt)]?.id) === cycle.id);
        const linked = prs.filter((p) => its.some((i) => i.number === p.issue));
        return { id: cycle.id, start: cycle.start, end: cycle.end, issues: its.length, prs: linked.length, merged: linked.filter((p) => p.state === "MERGED").length, intakeRunId: cycle.intakeRunId, intakeUrl: cycle.intakeUrl };
    }).reverse();

    return {
        repo: raw.repo,
        fetchedAt: raw.fetchedAt,
        now,
        fixture: raw.fixture ?? null,
        overall,
        overallNote,
        errors,
        summary: summaryOf({ cycle: current, items, needs, usage, alerts, resetAt }),
        config: {
            wipLimit: config.wipLimit, wip: config.wip, lineBudget: config.lineBudget, autoMerge: config.autoMerge,
            labels: config.labels, workflows: config.workflows,
            source: raw.configSource ?? { found: false, path: ".github/aw-factory.json", url: null, error: null },
        },
        policy,
        cycle: current ? { id: current.id, start: current.start, intakeRunId: current.intakeRunId, intakeUrl: current.intakeUrl, history } : { id: null, start: null, history },
        alerts,
        stations,
        narrative,
        signals: {
            leadTime: { medianMs: median(leadTimes), samples: leadTimes.length },
            alertsFixed: { fixed: alerts.cycle.fixed, total: alerts.cycle.total },
            merged: { merged: items.filter((i) => i.pr?.state === "MERGED").length, prs: items.filter((i) => i.pr).length },
            needsYou: needs.length,
            wip: { busy: activeFixers.filter((r) => r.status === "in_progress").length, waiting: activeFixers.filter((r) => r.status !== "in_progress").length, limit: config.wipLimit },
            peak: peakConcurrency(fixerRuns, now),
        },
        lanes: {
            lanes: laneRuns.map((r) => laneOf(r, itemByIssue.get(r.issue))),
            axis: { start: laneRuns[0]?.createdAt ?? null, end: laneRuns.length ? laneRuns.map((r) => r.endedAt ?? now).sort().at(-1) : null },
            panel: panelState([raw.runs], fixerRuns.length, [fixerRuns.some((r) => r.jobsState === "unavailable") ? "Step status unavailable for some runs" : null]),
        },
        items: { items, panel: panelState([raw.issues, raw.prs, raw.runs], items.length) },
        usage: { total: usage, collector: { status: raw.usage?.status ?? "idle", at: raw.usage?.at ?? null, error: raw.usage?.error ?? null } },
        runs: Object.fromEntries(cycleRuns.map((r) => [r.id, compactRun(r)])),
    };
}

function compactRun(run) {
    return {
        id: run.id, kind: run.kind, workflow: run.workflow, title: run.title, status: run.status, conclusion: run.conclusion,
        url: run.url, event: run.event, headBranch: run.headBranch, createdAt: run.createdAt, startedAt: run.startedAt, endedAt: run.endedAt,
        waitMs: run.waitMs, activeMs: run.activeMs, durationMs: run.durationMs, issue: run.issue, issueVia: run.issueVia,
        dispatchedBy: run.dispatchedBy, current: run.current, andon: run.andon, usage: run.usage, outcome: run.outcome ?? null,
        safeOutputs: run.safeOutputs, jobsState: run.jobsState, approval: run.approval,
    };
}

// Full detail for the drawer: everything in compactRun plus jobs and steps.
export function buildRunDetail(raw, runId) {
    const config = raw.config ?? mergeConfig();
    const now = raw.now ?? raw.fetchedAt;
    const run = (raw.runs?.value ?? []).find((r) => r.databaseId === Number(runId));
    if (!run) return null;
    const shaped = shapeRun(run, { raw, config, now, dispatched: dispatchLineage(raw.usage?.records) });
    if (!shaped.kind) return null;
    return { ...compactRun(shaped), jobs: shaped.jobs };
}
