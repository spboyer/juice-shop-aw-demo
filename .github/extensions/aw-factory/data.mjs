// Collects raw factory data from GitHub (the source of truth) through the gh
// CLI and gh-aw. Calls are coalesced and cached so the canvas respects rate
// limits: list calls share one 15s window, open-alert counts refresh every 5
// minutes, the cycle's alert states are read one at a time, finished runs' jobs,
// annotations and gh-aw records are cached per run ID (in memory and on disk),
// and the slow gh-aw command runs in the background without blocking /api/state.
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
    alertKey, alertSource, buildRunDetail, buildState, configFromFile, cycleFromLabels, deriveCycles, isDryRun, issueFields,
    kindOf, lineageFromLogs, mergeConfig, parseMarker, parseResetPlan, slimLogsRecord,
} from "./model.mjs";

export const DEFAULT_REPO = "spboyer/juice-shop-aw-demo";
const CONFIG_PATH = ".github/aw-factory.json";

const CACHE_VERSION = 2;
const CORE_TTL_MS = 15_000;
const ACTIVE_JOBS_TTL_MS = 10_000;
const ALERT_STATE_TTL_MS = 30_000;
const SLOW_TTL_MS = 5 * 60_000;
const WORKFLOWS_TTL_MS = 10 * 60_000;
const USAGE_RETRY_MS = 45_000;
const USAGE_MAX_ATTEMPTS = 2;
const GH_TIMEOUT_MS = 30_000;
const GH_AW_TIMEOUT_MS = 240_000;
const MAX_GH_PROCESSES = 4;
const RUN_LIMIT = 100;
const JOB_FETCH_LIMIT = 30;
const ALERT_STATE_LIMIT = 24;
const COPILOT_PR_LIMIT = 6;
const COMMENT_CHARS = 400;
// This API version returns the dispatched run's ID.
const DISPATCH_API_VERSION = "2026-03-10";
const RESET_FIND_ATTEMPTS = 5;
const RESET_FIND_DELAY_MS = 2_000;

// ---------------------------------------------------------------- gh process helpers

let running = 0;
const waiting = [];
async function withSlot(fn) {
    if (running >= MAX_GH_PROCESSES) await new Promise((resolve) => waiting.push(resolve));
    running += 1;
    try {
        return await fn();
    } finally {
        running -= 1;
        waiting.shift()?.();
    }
}

function ghText(args, { timeout = GH_TIMEOUT_MS, cwd } = {}) {
    return withSlot(() => new Promise((resolve, reject) => {
        execFile("gh", args, { timeout, cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
            if (error) {
                const message = (stderr || error.message || "").trim().split("\n").filter(Boolean).at(-1) ?? "gh failed";
                reject(new Error(error.killed ? `timed out after ${Math.round(timeout / 1000)}s` : message));
                return;
            }
            resolve(stdout);
        });
    }));
}

async function ghJson(args, options) {
    const text = await ghText(args, options);
    return JSON.parse(text || "null");
}

// Job logs carry ANSI colour codes. Newer gh refuses to print them without
// --allow-escape-sequences, a flag older gh lacks, so add it only when gh asks for it.
let logsNeedEscapeFlag = false;
async function ghLog(path) {
    const args = (allow) => ["api", ...(allow ? ["--allow-escape-sequences"] : []), path];
    try {
        return await ghText(args(logsNeedEscapeFlag));
    } catch (error) {
        if (logsNeedEscapeFlag || !error.message.includes("--allow-escape-sequences")) throw error;
        logsNeedEscapeFlag = true;
        return ghText(args(true));
    }
}

async function attempt(label, fn) {
    const at = new Date().toISOString();
    try {
        return { ok: true, at, value: await fn() };
    } catch (error) {
        return { ok: false, at, error: `${label}: ${error.message}` };
    }
}

const isNotFound = (error) => /404|Not Found/i.test(error?.message ?? "");

async function readJsonFile(path) {
    try {
        return JSON.parse(await readFile(path, "utf8"));
    } catch {
        return null;
    }
}

function slimJobs(response) {
    return (response?.jobs ?? []).map((j) => ({
        id: j.id,
        name: j.name,
        status: j.status,
        conclusion: j.conclusion,
        startedAt: j.started_at,
        completedAt: j.completed_at,
        url: j.html_url,
        steps: (j.steps ?? []).map((s) => ({
            number: s.number, name: s.name, status: s.status, conclusion: s.conclusion,
            startedAt: s.started_at, completedAt: s.completed_at,
        })),
    }));
}

// Only the latest few comments, trimmed: the model reads why an item was blocked.
function slimIssue(issue) {
    const comments = (issue.comments ?? []).slice(-3).map((c) => ({
        author: c.author?.login ?? null,
        createdAt: c.createdAt,
        body: (c.body ?? "").slice(0, COMMENT_CHARS),
    }));
    return { ...issue, comments };
}

function slimAlertState(source, a) {
    if (source === "cs") {
        return {
            state: a.state,
            severity: a.rule?.security_severity_level ?? a.rule?.severity ?? null,
            rule: a.rule?.id ?? null,
            path: a.most_recent_instance?.location?.path ?? null,
            fixedAt: a.fixed_at ?? null,
            url: a.html_url,
        };
    }
    return {
        state: a.state,
        severity: a.security_advisory?.severity ?? a.security_vulnerability?.severity ?? null,
        rule: a.dependency?.package?.name ?? null,
        path: a.dependency?.manifest_path ?? null,
        fixedAt: a.fixed_at ?? null,
        url: a.html_url,
    };
}

// ---------------------------------------------------------------- collector

class RepoCollector {
    constructor(repo) {
        this.repo = repo;
        const cacheRoot = process.env.LOCALAPPDATA ?? process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
        this.dir = join(cacheRoot, "aw-factory-cache", repo.replace(/[^A-Za-z0-9._-]+/g, "__"));
        this.core = null;               // { at, promise }
        this.slow = new Map();          // key -> { at, promise }
        this.jobs = new Map();          // runId -> { ok, at, value, final }
        this.annotations = new Map();   // jobId -> { ok, at, value }
        this.alertStates = new Map();   // "cs:78" -> { ok, at, value }
        this.copilotWork = new Map();   // PR number -> { ok, at, value: [{ event, at }] }
        this.usage = { status: "idle", at: null, error: null, records: {}, lineage: {}, attempted: {} };
        this.usagePromise = null;
        this.lastUsageAttempt = 0;
        this.resetPlans = new Map();    // dry-run reset run ID -> plan
        this.loaded = this.loadDisk();
    }

    // ------------------------------------------------ disk cache

    async loadDisk() {
        await mkdir(this.dir, { recursive: true });
        const cache = await readJsonFile(join(this.dir, "cache.json"));
        if (cache?.version !== CACHE_VERSION) return;
        Object.assign(this.usage, { records: cache.records ?? {}, lineage: cache.lineage ?? {}, attempted: cache.attempted ?? {} });
        if (Object.keys(this.usage.records).length) Object.assign(this.usage, { status: "ok", at: cache.usageAt ?? null });
        for (const [id, value] of Object.entries(cache.jobs ?? {})) this.jobs.set(Number(id), { ok: true, at: cache.savedAt, value, final: true });
        for (const [id, value] of Object.entries(cache.annotations ?? {})) this.annotations.set(Number(id), { ok: true, at: cache.savedAt, value });
    }

    saveDisk() {
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            const jobs = Object.fromEntries([...this.jobs].filter(([, v]) => v.final).map(([k, v]) => [k, v.value]));
            const annotations = Object.fromEntries([...this.annotations].filter(([, v]) => v.ok).map(([k, v]) => [k, v.value]));
            const body = {
                version: CACHE_VERSION, savedAt: new Date().toISOString(), usageAt: this.usage.at,
                records: this.usage.records, lineage: this.usage.lineage, attempted: this.usage.attempted,
                jobs, annotations,
            };
            writeFile(join(this.dir, "cache.json"), JSON.stringify(body)).catch((error) => {
                console.error(`aw-factory: could not write cache: ${error.message}`);
            });
        }, 500);
        this.saveTimer.unref?.();
    }

    // ------------------------------------------------ cached fetches

    cached(key, ttl, fn, force) {
        const hit = this.slow.get(key);
        if (!force && hit && Date.now() - hit.at < ttl) return hit.promise;
        const promise = fn();
        this.slow.set(key, { at: Date.now(), promise });
        return promise;
    }

    // A missing file is not an error: the canvas runs on defaults.
    repoConfig(force) {
        return this.cached("config", SLOW_TTL_MS, async () => {
            const source = { path: CONFIG_PATH, url: `https://github.com/${this.repo}/blob/HEAD/${CONFIG_PATH}` };
            try {
                const text = await this.rawFile(CONFIG_PATH);
                return { ok: true, value: configFromFile(JSON.parse(text)), source: { ...source, found: true, error: null } };
            } catch (error) {
                const missing = isNotFound(error);
                return { ok: missing, value: mergeConfig(), source: { ...source, url: missing ? null : source.url, found: false, error: missing ? null : error.message } };
            }
        }, force);
    }

    rawFile(path) {
        return ghText(["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${this.repo}/contents/${path}`]);
    }

    // The intake's gh-aw source (.md next to its .lock.yml): its frontmatter is
    // the factory's policy (model, timeout, output limits, AIC cap).
    policySources(workflows, config, force) {
        return this.cached("policy", SLOW_TTL_MS, () => attempt("workflow sources", async () => {
            const lock = (workflows ?? []).find((w) => w.name === config.workflows.intake && /\.lock\.ya?ml$/.test(w.path));
            if (!lock) return {};
            const path = lock.path.replace(/\.lock\.ya?ml$/, ".md");
            const url = `https://github.com/${this.repo}/blob/HEAD/${path}`;
            try {
                return { intake: { path, url, text: await this.rawFile(path) } };
            } catch (error) {
                return { intake: { path, url, text: null, error: isNotFound(error) ? "workflow source not found" : error.message } };
            }
        }), force);
    }

    workflows(force) {
        return this.cached("workflows", WORKFLOWS_TTL_MS, () => attempt("workflows", async () => {
            const json = await ghJson(["api", `repos/${this.repo}/actions/workflows?per_page=100`]);
            return (json?.workflows ?? []).map((w) => ({ id: w.id, name: w.name, path: w.path, state: w.state }));
        }), force);
    }

    // Open alerts by number and severity: two paginated reads, one after the other.
    openAlerts(config, force) {
        return this.cached("alerts", SLOW_TTL_MS, async () => {
            const read = async (enabled, label, path, jq) => {
                if (!enabled) return null;
                return attempt(label, async () => {
                    const text = await ghText(["api", `repos/${this.repo}/${path}?state=open&per_page=100`, "--paginate", "--jq", jq], { timeout: 60_000 });
                    return text.split(/\r?\n/).filter(Boolean).map((line) => {
                        const [number, severity, rule] = line.split("\t");
                        return { number: Number(number), severity: severity || null, rule: rule || null };
                    });
                });
            };
            const codeScanning = await read(config.alerts.codeScanning, "code scanning alerts", "code-scanning/alerts",
                ".[] | [.number, (.rule.security_severity_level // .rule.severity), .rule.id] | @tsv");
            const dependabot = await read(config.alerts.dependabot, "Dependabot alerts", "dependabot/alerts",
                ".[] | [.number, .security_advisory.severity, .dependency.package.name] | @tsv");
            return { codeScanning, dependabot };
        }, force);
    }

    // The current cycle's alerts, read one at a time. A fixed alert stays fixed, so
    // it is never read again; an open one is re-read after ALERT_STATE_TTL_MS.
    async ensureAlertStates(keys, force) {
        for (const key of keys.slice(0, ALERT_STATE_LIMIT)) {
            const hit = this.alertStates.get(key);
            if (hit?.ok && hit.value.state === "fixed") continue;
            if (hit && !force && Date.now() - Date.parse(hit.at) < ALERT_STATE_TTL_MS) continue;
            const [source, number] = key.split(":");
            const path = source === "cs" ? `code-scanning/alerts/${number}` : `dependabot/alerts/${number}`;
            this.alertStates.set(key, await attempt(`alert ${key}`, async () => slimAlertState(source, await ghJson(["api", `repos/${this.repo}/${path}`]))));
        }
        return Object.fromEntries(keys.map((k) => [k, this.alertStates.get(k)]).filter(([, v]) => v));
    }

    // Copilot cloud agent sessions on open Copilot-route PRs, from the PR's issue
    // timeline (copilot_work_started / copilot_work_finished). Read one at a time;
    // a closed PR's events are final, an open one is re-read after ALERT_STATE_TTL_MS.
    async ensureCopilotWork(prs, config, force) {
        const copilot = prs.filter((p) => (p.headRefName ?? "").startsWith("copilot/")
            || (p.labels ?? []).some((l) => l.name === `${config.labels.routePrefix}copilot`));
        const open = copilot.filter((p) => p.state === "OPEN").slice(0, COPILOT_PR_LIMIT);
        for (const pr of open) {
            const hit = this.copilotWork.get(pr.number);
            if (hit && !force && Date.now() - Date.parse(hit.at) < ALERT_STATE_TTL_MS) continue;
            this.copilotWork.set(pr.number, await attempt(`timeline for PR #${pr.number}`, async () => {
                const text = await ghText(["api", `repos/${this.repo}/issues/${pr.number}/timeline?per_page=100`, "--paginate", "--jq",
                    '.[] | select(.event == "copilot_work_started" or .event == "copilot_work_finished") | {event, at: .created_at}']);
                return text.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
            }));
        }
        return Object.fromEntries(copilot.map((p) => [p.number, this.copilotWork.get(p.number)]).filter(([, v]) => v));
    }

    async fetchCore() {
        const repoConfig = await this.repoConfig();
        const config = repoConfig.value;
        const [issues, prs, runs] = await Promise.all([
            attempt("issues", async () => (await ghJson(["issue", "list", "-R", this.repo, "--label", config.labels.demo, "--state", "all", "-L", "100",
                "--json", "number,title,state,labels,body,url,createdAt,updatedAt,closedAt,comments"])).map(slimIssue)),
            attempt("pull requests", () => ghJson(["pr", "list", "-R", this.repo, "--state", "all", "-L", "60",
                "--json", "number,title,state,body,url,headRefName,baseRefName,additions,deletions,createdAt,updatedAt,mergedAt,closedAt,labels,isDraft,statusCheckRollup,closingIssuesReferences,author,assignees,autoMergeRequest"])),
            attempt("workflow runs", () => ghJson(["run", "list", "-R", this.repo, "-L", String(RUN_LIMIT),
                "--json", "databaseId,number,workflowName,displayTitle,status,conclusion,createdAt,startedAt,updatedAt,url,event,headBranch"])),
        ]);
        return { config, configSource: repoConfig.source, issues, prs, runs };
    }

    async ensureJobs(runs, force) {
        const now = Date.now();
        const todo = runs.filter((run) => {
            const hit = this.jobs.get(run.databaseId);
            if (!hit) return true;
            if (hit.final) return false;
            return force || now - Date.parse(hit.at) > ACTIVE_JOBS_TTL_MS || run.status === "completed";
        });
        await Promise.all(todo.map(async (run) => {
            const result = await attempt(`jobs for run ${run.databaseId}`, async () =>
                slimJobs(await ghJson(["api", `repos/${this.repo}/actions/runs/${run.databaseId}/jobs?per_page=100`])));
            if (!result.ok) {
                const previous = this.jobs.get(run.databaseId);
                this.jobs.set(run.databaseId, previous ? { ...previous, error: result.error } : result);
                return;
            }
            const final = run.status === "completed" && result.value.every((j) => j.status === "completed");
            this.jobs.set(run.databaseId, { ...result, final });
            if (final) await this.ensureAnnotations(result.value.filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out"));
        }));
        if (todo.length) this.saveDisk();
    }

    async ensureAnnotations(jobs) {
        await Promise.all(jobs.filter((j) => !this.annotations.has(j.id)).map(async (job) => {
            const result = await attempt(`annotations for job ${job.id}`, async () => {
                const list = await ghJson(["api", `repos/${this.repo}/check-runs/${job.id}/annotations`]);
                return (list ?? []).map((a) => ({ level: a.annotation_level, title: a.title ?? null, message: a.message }));
            });
            if (result.ok) this.annotations.set(job.id, result);
        }));
    }

    // ------------------------------------------------ gh-aw usage (background, intake only)

    maybeCollectUsage(runs, workflows, config) {
        const lock = (workflows ?? []).find((w) => w.name === config.workflows.intake && /\.lock\.ya?ml$/.test(w.path));
        if (!lock) return;
        const intake = runs.filter((r) => kindOf(r, config) === "intake");
        const missing = intake.filter((r) => r.status === "completed" && !this.usage.records[r.databaseId]
            && (this.usage.attempted[r.databaseId] ?? 0) < USAGE_MAX_ATTEMPTS);
        if (!missing.length || this.usagePromise || Date.now() - this.lastUsageAttempt < USAGE_RETRY_MS) return;
        const target = `${this.repo}/${lock.path.split("/").pop().replace(/\.lock\.ya?ml$/, "")}`;
        const minId = Math.min(...missing.map((r) => r.databaseId));
        const count = Math.min(40, intake.filter((r) => r.databaseId >= minId).length + 2);
        this.lastUsageAttempt = Date.now();
        this.usage.status = "collecting";
        this.usagePromise = this.collectUsage(target, minId, count, missing).finally(() => { this.usagePromise = null; });
    }

    async collectUsage(target, minId, count, missing) {
        const out = join(this.dir, "gh-aw-logs");
        try {
            await mkdir(out, { recursive: true });
            const json = await ghJson(["aw", "logs", target, "--json", "-v", "-c", String(count),
                "--after-run-id", String(minId - 1), "-o", out], { timeout: GH_AW_TIMEOUT_MS, cwd: this.dir });
            for (const run of json?.runs ?? []) {
                if (run.status === "completed") this.usage.records[Number(run.run_id)] = slimLogsRecord(run);
            }
            Object.assign(this.usage.lineage, lineageFromLogs(json));
            for (const run of missing) {
                if (!this.usage.records[run.databaseId]) this.usage.attempted[run.databaseId] = (this.usage.attempted[run.databaseId] ?? 0) + 1;
            }
            Object.assign(this.usage, { status: "ok", at: new Date().toISOString(), error: null });
        } catch (error) {
            for (const run of missing) this.usage.attempted[run.databaseId] = (this.usage.attempted[run.databaseId] ?? 0) + 1;
            Object.assign(this.usage, {
                status: Object.keys(this.usage.records).length ? "ok" : "unavailable",
                at: new Date().toISOString(),
                error: `gh aw logs: ${error.message}`,
            });
        }
        this.saveDisk();
    }

    // ------------------------------------------------ assembly

    collect(force = false) {
        if (force || !this.core || Date.now() - this.core.at >= CORE_TTL_MS) {
            const promise = this.loaded.then(() => this.assemble(force));
            this.core = { at: Date.now(), promise };
            promise.catch(() => { this.core = null; });
        }
        return this.core.promise;
    }

    // Alert keys of the current cycle's issues, the ones whose state the canvas tracks.
    cycleAlertKeys(issues, runs, config) {
        const current = deriveCycles(runs, config).at(-1);
        if (!current) return [];
        const keys = [];
        for (const issue of issues) {
            const marker = parseMarker(issue.body);
            const m = marker && !marker.invalid ? marker : null;
            const cycle = m?.cycle ?? cycleFromLabels(issue.labels, config.labels.cyclePrefixes);
            if (cycle ? cycle !== current.id : issue.createdAt < current.start) continue;
            const fields = issueFields(issue.body);
            const finding = m?.finding ?? fields.finding;
            const source = alertSource(finding, m?.route ?? fields.route);
            const numbers = m?.alerts?.length ? m.alerts : fields.alerts.length ? fields.alerts : finding?.startsWith("cs:") ? [Number(finding.slice(3))] : [];
            for (const n of numbers) if (Number.isInteger(n) && n > 0) keys.push(alertKey(source, n));
        }
        return [...new Set(keys)];
    }

    async assemble(force) {
        const { config, configSource, issues, prs, runs } = await this.fetchCore();
        const runList = runs.ok ? runs.value : [];
        const workflows = await this.workflows(force);
        const start = deriveCycles(runList, config).at(-1)?.start ?? null;
        const watched = runList.filter((r) => ["intake", "fix", "agent"].includes(kindOf(r, config)) && (!start || r.createdAt >= start));
        const alerts = await this.openAlerts(config, force);
        const [policy, , alertStates, copilotWork] = await Promise.all([
            workflows.ok ? this.policySources(workflows.value, config, force) : workflows,
            this.ensureJobs(watched.slice(0, JOB_FETCH_LIMIT), force),
            this.ensureAlertStates(issues.ok ? this.cycleAlertKeys(issues.value, runList, config) : [], force),
            this.ensureCopilotWork(prs.ok ? prs.value : [], config, force),
        ]);
        if (runs.ok && workflows.ok) this.maybeCollectUsage(runList, workflows.value, config);
        return {
            repo: this.repo,
            fetchedAt: new Date().toISOString(),
            config,
            configSource,
            issues, prs, runs,
            alerts,
            alertStates,
            copilotWork,
            policy,
            workflowNames: workflows.ok ? workflows.value.map((w) => w.name) : null,
        };
    }

    // Jobs, annotations and usage are read at render time so background
    // collection shows up on the next poll without refetching the lists.
    snapshot(raw) {
        const jobs = {};
        for (const run of raw.runs.value ?? []) {
            const hit = this.jobs.get(run.databaseId);
            if (hit) jobs[run.databaseId] = { ok: hit.ok, at: hit.at, value: hit.value, error: hit.error };
        }
        return {
            ...raw,
            jobs,
            annotations: Object.fromEntries(this.annotations),
            usage: {
                ...this.usage,
                collecting: Boolean(this.usagePromise),
                exhausted: Object.entries(this.usage.attempted)
                    .filter(([id, n]) => n >= USAGE_MAX_ATTEMPTS && !this.usage.records[id]).map(([id]) => Number(id)),
            },
            now: new Date().toISOString(),
        };
    }

    async state(force) {
        return buildState(this.snapshot(await this.collect(force)));
    }

    async runDetail(runId) {
        const raw = await this.collect(false);
        const run = (raw.runs.value ?? []).find((r) => r.databaseId === Number(runId));
        if (!run) return null;
        await this.ensureJobs([run], false);
        const hit = this.jobs.get(run.databaseId);
        await this.ensureAnnotations((hit?.value ?? []).filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out"));
        return buildRunDetail(this.snapshot(raw), run.databaseId);
    }

    // The only write the canvas performs: dispatch the reset workflow, which does
    // the actual work on GitHub and records every change in its run summary.
    // A dry run (the preview) changes nothing; the applied reset must follow a
    // completed, successful dry run (checked by the server).
    async dispatchReset({ dryRun, restartIntake }) {
        const config = (await this.repoConfig()).value;
        const ref = (await ghText(["api", `repos/${this.repo}`, "--jq", ".default_branch"])).trim();
        const since = Date.now();
        const text = await ghText(["api", "-X", "POST", "-H", `X-GitHub-Api-Version: ${DISPATCH_API_VERSION}`,
            `repos/${this.repo}/actions/workflows/${config.resetWorkflowFile}/dispatches`,
            "-f", `ref=${ref}`, "-f", `inputs[dry_run]=${dryRun ? "true" : "false"}`,
            "-f", `inputs[restart_intake]=${!dryRun && restartIntake ? "true" : "false"}`]);
        this.core = null;
        let runId = null;
        try { runId = JSON.parse(text || "null")?.workflow_run_id ?? null; } catch { runId = null; }
        if (!runId) runId = await this.findDispatchedReset(config, dryRun, since);
        return { runId, url: runId ? `https://github.com/${this.repo}/actions/runs/${runId}` : null };
    }

    // Older API versions return 204 without a run ID: find the run we just created.
    async findDispatchedReset(config, dryRun, since) {
        for (let attempt = 0; attempt < RESET_FIND_ATTEMPTS; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, RESET_FIND_DELAY_MS));
            const runs = await ghJson(["run", "list", "-R", this.repo, "--workflow", config.resetWorkflowFile, "-L", "5",
                "--json", "databaseId,displayTitle,createdAt"]);
            const match = (runs ?? []).find((r) => Date.parse(r.createdAt) >= since - 10_000 && isDryRun(r) === dryRun);
            if (match) return match.databaseId;
        }
        return null;
    }

    // A run of the reset workflow, shaped for the dialog. Rejects other workflows' runs.
    async resetRun(runId) {
        const config = (await this.repoConfig()).value;
        const run = await ghJson(["api", `repos/${this.repo}/actions/runs/${runId}`]);
        if (run?.path && !run.path.endsWith(`/${config.resetWorkflowFile}`)) throw new Error(`Run ${runId} is not a ${config.workflows.reset} run`);
        return {
            runId: run.id, url: run.html_url, title: run.display_title, status: run.status, conclusion: run.conclusion,
            dryRun: isDryRun({ displayTitle: run.display_title }), createdAt: run.created_at, updatedAt: run.updated_at,
        };
    }

    // Status of an applied reset. Once it completes, the next state read starts
    // fresh so the new cycle shows without waiting for the cache to expire.
    async resetStatus(runId) {
        const shaped = await this.resetRun(runId);
        if (shaped.status === "completed") this.core = null;
        return shaped;
    }

    // Status of a dry-run reset and, once it completes, the plan it logged.
    async resetPreview(runId) {
        const shaped = await this.resetRun(runId);
        if (shaped.status !== "completed") return { ...shaped, plan: null };
        if (shaped.conclusion !== "success") return { ...shaped, plan: null, error: `The dry run ${shaped.conclusion}` };
        const cached = this.resetPlans.get(shaped.runId);
        if (cached) return { ...shaped, plan: cached };
        let logs;
        try {
            const jobs = await ghJson(["api", `repos/${this.repo}/actions/runs/${shaped.runId}/jobs`]);
            logs = await Promise.all((jobs?.jobs ?? []).map((j) => ghLog(`repos/${this.repo}/actions/jobs/${j.id}/logs`)));
        } catch (error) {
            // The run finished but its plan is unreadable for now: report that, keep polling.
            return { ...shaped, plan: null, planError: `Could not read the dry run's log: ${error.message}` };
        }
        const plan = parseResetPlan(logs.join("\n"));
        this.resetPlans.set(shaped.runId, plan);
        return { ...shaped, plan };
    }
}

const collectors = new Map();
export function collectorFor(repo) {
    if (!collectors.has(repo)) collectors.set(repo, new RepoCollector(repo));
    return collectors.get(repo);
}
