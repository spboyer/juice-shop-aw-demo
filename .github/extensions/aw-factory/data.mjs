// Collects raw factory data from GitHub (the source of truth) through the gh
// CLI and gh-aw. Calls are coalesced and cached so the canvas respects rate
// limits: list calls share one 15s window, finished runs' jobs, annotations,
// gh-aw records and audits are cached per run ID (in memory and on disk), and
// the slow gh-aw commands run in the background without blocking /api/state.
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    buildRunDetail, buildState, configFromFile, deriveCycles, isDryRun, isFactoryPr, kindOf, lineageFromLogs,
    mergeConfig, parseResetPlan, slimAudit, slimLogsRecord, toolRecommendation,
} from "./model.mjs";

export const DEFAULT_REPO = "spboyer/nuget-gallery-aw-demo";
const CONFIG_PATH = ".github/aw-factory.json";
// This API version returns the dispatched run's ID.
const DISPATCH_API_VERSION = "2026-03-10";
const RESET_FIND_ATTEMPTS = 5;
const RESET_FIND_DELAY_MS = 2000;

const CACHE_VERSION = 1;
const CORE_TTL_MS = 15_000;
const ACTIVE_JOBS_TTL_MS = 10_000;
const SLOW_TTL_MS = 5 * 60_000;
const WORKFLOWS_TTL_MS = 10 * 60_000;
const USAGE_RETRY_MS = 45_000;
const USAGE_MAX_ATTEMPTS = 2;
const GH_TIMEOUT_MS = 30_000;
const GH_AW_TIMEOUT_MS = 240_000;
const MAX_GH_PROCESSES = 4;
const RUN_LIMIT = 100;
const JOB_FETCH_LIMIT = 30;
const AUDIT_WARM_LIMIT = 8;
const AGENTIC_KINDS = ["assessment", "intake", "worker"];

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

// Package versions and references live in these files.
const PACKAGE_FILE_RE = /(\.(csproj|fsproj|vbproj|props|targets)|packages\.config)$/i;
const NUGET_REGISTRATION = "https://api.nuget.org/v3/registration5-gz-semver2";
const NUGET_TIMEOUT_MS = 15_000;

async function fetchJson(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(NUGET_TIMEOUT_MS), headers: { "User-Agent": "aw-factory-canvas" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
}

// Reads the catalog entry's deprecation block: reasons and the alternate package.
async function nugetDeprecation(id, version) {
    const leaf = await fetchJson(`${NUGET_REGISTRATION}/${encodeURIComponent(id.toLowerCase())}/${encodeURIComponent(version.toLowerCase())}.json`);
    const entry = typeof leaf.catalogEntry === "string" ? await fetchJson(leaf.catalogEntry) : leaf.catalogEntry;
    const dep = entry?.deprecation;
    return dep
        ? { deprecated: true, reasons: Array.isArray(dep.reasons) ? dep.reasons : [], alternate: dep.alternatePackage?.id ?? null }
        : { deprecated: false, reasons: [], alternate: null };
}

async function findFile(dir, name, depth = 4) {
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch {
        return null;
    }
    if (entries.some((e) => e.isFile() && e.name === name)) return join(dir, name);
    if (depth <= 0) return null;
    for (const entry of entries.filter((e) => e.isDirectory())) {
        const found = await findFile(join(dir, entry.name), name, depth - 1);
        if (found) return found;
    }
    return null;
}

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

function slimDetection(result) {
    if (!result) return null;
    return {
        conclusion: result.conclusion ?? result.job_result ?? null,
        promptInjection: result.prompt_injection === true,
        secretLeak: result.secret_leak === true,
        maliciousPatch: result.malicious_patch === true,
    };
}

// ---------------------------------------------------------------- collector

class RepoCollector {
    constructor(repo) {
        this.repo = repo;
        this.dir = join(tmpdir(), "aw-factory-cache", repo.replace(/[^A-Za-z0-9._-]+/g, "__"));
        this.core = null;               // { at, promise }
        this.slow = new Map();          // key -> { at, promise }
        this.jobs = new Map();          // runId -> { ok, at, value, final }
        this.annotations = new Map();   // jobId -> { ok, at, value }
        this.ciAnnotations = new Map(); // check url -> text
        this.usage = { status: "idle", at: null, error: null, records: {}, lineage: {}, attempted: {} };
        this.usagePromise = null;
        this.lastUsageAttempt = 0;
        this.audits = new Map();        // runId -> { status, at, value, error }
        this.prFiles = new Map();       // "number@updatedAt" -> { ok, at, value: [{ filename, patch }] }
        this.deprecations = new Map();  // "id@version" -> { ok, at, value: { deprecated, reasons, alternate } }
        this.resetPlans = new Map();    // dry-run reset runId -> parsed plan
        this.auditQueue = Promise.resolve();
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
        for (const [url, text] of Object.entries(cache.ciAnnotations ?? {})) this.ciAnnotations.set(url, text);
    }

    saveDisk() {
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            const jobs = Object.fromEntries([...this.jobs].filter(([, v]) => v.final).map(([k, v]) => [k, v.value]));
            const annotations = Object.fromEntries([...this.annotations].filter(([, v]) => v.ok).map(([k, v]) => [k, v.value]));
            const body = {
                version: CACHE_VERSION, savedAt: new Date().toISOString(), usageAt: this.usage.at,
                records: this.usage.records, lineage: this.usage.lineage, attempted: this.usage.attempted,
                jobs, annotations, ciAnnotations: Object.fromEntries(this.ciAnnotations),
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

    repoConfig(force) {
        return this.cached("config", SLOW_TTL_MS, async () => {
            const source = { path: CONFIG_PATH, url: `https://github.com/${this.repo}/blob/HEAD/${CONFIG_PATH}` };
            try {
                const text = await ghText(["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${this.repo}/contents/${CONFIG_PATH}`]);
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

    defaultBranch() {
        return this.cached("default-branch", WORKFLOWS_TTL_MS, async () => (await ghText(["api", `repos/${this.repo}`, "--jq", ".default_branch"])).trim() || "main");
    }

    // The intake and worker workflow sources (gh-aw .md next to each .lock.yml):
    // their frontmatter is the factory's policy (models, timeouts, output limits).
    policySources(workflows, config, force) {
        return this.cached("policy", SLOW_TTL_MS, () => attempt("workflow sources", async () => {
            const value = {};
            await Promise.all([["intake", config.workflows.intake], ["worker", config.workflows.worker]].map(async ([kind, name]) => {
                const lock = (workflows ?? []).find((w) => w.name === name && /\.lock\.ya?ml$/.test(w.path));
                if (!lock) return;
                const path = lock.path.replace(/\.lock\.ya?ml$/, ".md");
                const url = `https://github.com/${this.repo}/blob/HEAD/${path}`;
                try {
                    value[kind] = { path, url, text: await this.rawFile(path) };
                } catch (error) {
                    value[kind] = { path, url, text: null, error: isNotFound(error) ? "workflow source not found" : error.message };
                }
            }));
            return value;
        }), force);
    }

    // Tool identity for the assessment header: config first, else the version the
    // assessment README records for the plugin.
    assessmentTool(config) {
        const a = config.assessment;
        return this.cached(`tool:${a.readmePath}`, SLOW_TTL_MS, async () => {
            const tool = { name: a.tool, plugin: a.plugin, version: a.toolVersion, versionSource: a.toolVersion ? CONFIG_PATH : null };
            if (tool.version || !a.readmePath || !a.plugin) return tool;
            try {
                const text = await this.rawFile(a.readmePath);
                const escaped = a.plugin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const version = text.match(new RegExp(`${escaped}\\b[^\\n]*?\\bv(\\d+(?:\\.\\d+){1,3})\\b`, "i"))?.[1];
                if (version) Object.assign(tool, { version, versionSource: a.readmePath });
            } catch (error) {
                if (!isNotFound(error)) console.error(`aw-factory: ${a.readmePath}: ${error.message}`);
            }
            return tool;
        });
    }

    workflows(force) {
        return this.cached("workflows", WORKFLOWS_TTL_MS, () => attempt("workflows", async () => {
            const json = await ghJson(["api", `repos/${this.repo}/actions/workflows?per_page=100`]);
            return (json?.workflows ?? []).map((w) => ({ id: w.id, name: w.name, path: w.path, state: w.state }));
        }), force);
    }

    async fetchCore() {
        const repoConfig = await this.repoConfig();
        const config = repoConfig.value;
        const [issues, prs, runs] = await Promise.all([
            attempt("issues", () => ghJson(["issue", "list", "-R", this.repo, "--label", config.labels.demo, "--state", "all", "-L", "100",
                "--json", "number,title,state,labels,body,url,createdAt,updatedAt,closedAt"])),
            attempt("pull requests", () => ghJson(["pr", "list", "-R", this.repo, "--state", "all", "-L", "60",
                "--json", "number,title,state,body,url,headRefName,baseRefName,additions,deletions,createdAt,updatedAt,mergedAt,closedAt,labels,isDraft,statusCheckRollup,closingIssuesReferences,author"])),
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

    // Package and project-file diffs of the current cycle's factory PRs, so the
    // trail can compare what was delivered with what the tool recommended.
    async ensurePrFiles(prs, config, start) {
        const wanted = prs.filter((p) => isFactoryPr(p, config) && (!start || Date.parse(p.createdAt) >= Date.parse(start)));
        const out = {};
        await Promise.all(wanted.map(async (pr) => {
            const key = `${pr.number}@${pr.updatedAt}`;
            let hit = this.prFiles.get(key);
            if (!hit || (!hit.ok && Date.now() - Date.parse(hit.at) > SLOW_TTL_MS)) {
                const at = new Date().toISOString();
                try {
                    const files = await ghJson(["api", `repos/${this.repo}/pulls/${pr.number}/files?per_page=100`]);
                    hit = { ok: true, at, value: (files ?? []).filter((f) => PACKAGE_FILE_RE.test(f.filename)).map((f) => ({ filename: f.filename, patch: f.patch ?? "" })) };
                } catch (error) {
                    hit = { ok: false, at, error: `PR #${pr.number} files: ${error.message}` };
                }
                this.prFiles.set(key, hit);
            }
            out[pr.number] = hit;
        }));
        return out;
    }

    // nuget.org deprecation metadata for each package version the tool recommends.
    // Public data; cached for the life of the process.
    async ensureDeprecations(json) {
        const targets = new Map();
        for (const project of json?.projects ?? []) {
            for (const instance of project.ruleInstances ?? []) {
                const rec = toolRecommendation(instance);
                if (rec?.kind === "package" && rec.toId && rec.toVersion) targets.set(`${rec.toId.toLowerCase()}@${rec.toVersion.toLowerCase()}`, rec);
            }
        }
        const out = {};
        await Promise.all([...targets].map(async ([key, rec]) => {
            let hit = this.deprecations.get(key);
            if (!hit || (!hit.ok && Date.now() - Date.parse(hit.at) > SLOW_TTL_MS)) {
                const at = new Date().toISOString();
                try {
                    hit = { ok: true, at, value: await nugetDeprecation(rec.toId, rec.toVersion) };
                } catch (error) {
                    hit = { ok: false, at, error: `nuget.org ${key}: ${error.message}` };
                }
                this.deprecations.set(key, hit);
            }
            out[key] = hit;
        }));
        return out;
    }

    async ensureCiAnnotations(prs, config) {
        const failing = prs.filter((p) => p.state === "OPEN" && isFactoryPr(p, config))
            .flatMap((p) => p.statusCheckRollup ?? [])
            .filter((c) => c.status === "COMPLETED" && !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion)
                && c.detailsUrl && !this.ciAnnotations.has(c.detailsUrl));
        await Promise.all(failing.map(async (check) => {
            const jobId = check.detailsUrl.match(/\/job\/(\d+)/)?.[1];
            if (!jobId) return;
            try {
                const list = await ghJson(["api", `repos/${this.repo}/check-runs/${jobId}/annotations`]);
                const messages = (list ?? []).filter((a) => a.annotation_level === "failure").map((a) => a.message);
                const text = messages.find((m) => !/^Process completed with exit code/i.test(m)) ?? messages[0];
                if (text) this.ciAnnotations.set(check.detailsUrl, text);
            } catch (error) {
                console.error(`aw-factory: annotations for ${check.detailsUrl}: ${error.message}`);
            }
        }));
    }

    assessment(runs, config, force) {
        const latest = runs.filter((r) => kindOf(r, config) === "assessment").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        const success = latest.find((r) => r.status === "completed" && r.conclusion === "success");
        const key = `assessment:${success?.databaseId ?? "committed"}`;
        return this.cached(key, success ? Infinity : SLOW_TTL_MS, () => attempt("assessment", async () => {
            const notes = [];
            if (success) {
                try {
                    return await this.assessmentFromArtifact(success, config);
                } catch (error) {
                    notes.push(`Artifact from ${config.workflows.assessment} run ${success.databaseId} unavailable (${error.message}); showing the committed report`);
                }
            } else if (latest.length) {
                notes.push(`No successful ${config.workflows.assessment} run yet; showing the committed report`);
            } else {
                notes.push(`No ${config.workflows.assessment} workflow run in this repository yet; showing the committed report`);
            }
            const committed = await this.assessmentFromRepo(config);
            if (committed) committed.notes = notes;
            return committed;
        }), force);
    }

    async assessmentFromArtifact(run, config) {
        const target = join(this.dir, `assessment-${run.databaseId}`);
        let file = await findFile(target, "assessment.json");
        if (!file) {
            await mkdir(target, { recursive: true });
            await ghText(["run", "download", String(run.databaseId), "-R", this.repo, "-n", config.assessment.artifact, "-D", target], { timeout: 120_000 });
            file = await findFile(target, "assessment.json");
        }
        if (!file) throw new Error(`artifact ${config.assessment.artifact} has no assessment.json`);
        const json = await readJsonFile(file);
        // The artifact carries the report files; the package count lives next to the committed copy.
        let deps = await readJsonFile(join(file, "..", "dependencies-health.json"));
        const base = config.assessment.committedPath.replace(/\/+$/, "");
        if (!deps) {
            try {
                deps = JSON.parse(await ghText(["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${this.repo}/contents/${base}/dependencies-health.json`]));
            } catch (error) {
                if (!isNotFound(error)) console.error(`aw-factory: dependencies-health.json: ${error.message}`);
            }
        }
        // The workflow publishes the committed tool output, so its files are browsable there.
        const blob = (p) => `https://github.com/${this.repo}/blob/HEAD/${base}/${p}`;
        return {
            source: "artifact",
            sourceLabel: `Artifact "${config.assessment.artifact}" from ${config.workflows.assessment} run ${run.databaseId}`,
            runId: run.databaseId,
            json,
            packages: deps?.packageGovernance ? { total: deps.packageGovernance.totalDistinctPackages ?? null } : null,
            links: [
                { kind: "run", label: "Assessment run and artifact", url: run.url },
                { kind: "report", label: "Assessment report (committed copy)", url: blob("assessment.md") },
                { kind: "graph", label: "Project graph", url: blob("assessment/project-graph.md") },
                { kind: "packages", label: "Package details", url: blob("assessment/nuget/aggregate-packages.md") },
                { kind: "csv", label: "Findings CSV", url: blob("assessment.csv") },
            ],
            notes: [],
        };
    }

    async assessmentFromRepo(config) {
        const base = config.assessment.committedPath.replace(/\/+$/, "");
        const raw = (path) => ghText(["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${this.repo}/contents/${path}`]);
        let json;
        try {
            json = JSON.parse(await raw(`${base}/assessment.json`));
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
        let packages = null;
        try {
            const deps = JSON.parse(await raw(`${base}/dependencies-health.json`));
            packages = { total: deps?.packageGovernance?.totalDistinctPackages ?? null };
        } catch (error) {
            if (!isNotFound(error)) console.error(`aw-factory: dependencies-health.json: ${error.message}`);
        }
        const blob = (p) => `https://github.com/${this.repo}/blob/HEAD/${base}/${p}`;
        return {
            source: "committed",
            sourceLabel: `Committed report: ${base} (default branch)`,
            json,
            packages,
            links: [
                { kind: "report", label: "Assessment report", url: blob("assessment.md") },
                { kind: "graph", label: "Project graph", url: blob("assessment/project-graph.md") },
                { kind: "packages", label: "Package details", url: blob("assessment/nuget/aggregate-packages.md") },
                { kind: "csv", label: "Findings CSV", url: blob("assessment.csv") },
            ],
            notes: [],
        };
    }

    // ------------------------------------------------ gh-aw usage (background)

    agenticWorkflowIds(workflows, config) {
        const names = [config.workflows.assessment, config.workflows.intake, config.workflows.worker];
        return (workflows ?? [])
            .filter((w) => names.includes(w.name) && /\.lock\.ya?ml$/.test(w.path))
            .map((w) => `${this.repo}/${w.path.split("/").pop().replace(/\.lock\.ya?ml$/, "")}`);
    }

    maybeCollectUsage(runs, workflows, config) {
        // Only gh-aw (.lock.yml) workflows have gh aw logs records; a plain Actions assessment has none.
        const ghAw = new Set((workflows ?? []).filter((w) => /\.lock\.ya?ml$/.test(w.path)).map((w) => w.name));
        const agentic = runs.filter((r) => AGENTIC_KINDS.includes(kindOf(r, config)) && ghAw.has(r.workflowName));
        const missing = agentic.filter((r) => r.status === "completed" && !this.usage.records[r.databaseId]
            && (this.usage.attempted[r.databaseId] ?? 0) < USAGE_MAX_ATTEMPTS);
        if (!missing.length || this.usagePromise || Date.now() - this.lastUsageAttempt < USAGE_RETRY_MS) return;
        const targets = this.agenticWorkflowIds(workflows, config);
        if (!targets.length) {
            Object.assign(this.usage, { status: "unavailable", at: new Date().toISOString(), error: "No gh-aw (.lock.yml) factory workflows found" });
            return;
        }
        const minId = Math.min(...missing.map((r) => r.databaseId));
        const count = Math.min(80, agentic.filter((r) => r.databaseId >= minId).length + 2);
        this.lastUsageAttempt = Date.now();
        this.usage.status = "collecting";
        this.usagePromise = this.collectUsage(targets, minId, count, missing).finally(() => { this.usagePromise = null; });
    }

    async collectUsage(targets, minId, count, missing) {
        const out = join(this.dir, "gh-aw-logs");
        try {
            await mkdir(out, { recursive: true });
            const json = await ghJson(["aw", "logs", ...targets, "--json", "-v", "-c", String(count),
                "--after-run-id", String(minId - 1), "-o", out], { timeout: GH_AW_TIMEOUT_MS, cwd: this.dir });
            for (const run of json?.runs ?? []) {
                if (run.status !== "completed") continue;
                const record = slimLogsRecord(run);
                const detectionFile = run.logs_path ? await findFile(run.logs_path, "detection_result.json", 3) : null;
                record.detection = slimDetection(detectionFile ? await readJsonFile(detectionFile) : null);
                this.usage.records[record.runId] = record;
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

    // ------------------------------------------------ gh-aw audit (lazy, per run)

    requestAudit(run) {
        const id = run.databaseId;
        const existing = this.audits.get(id);
        if (existing && existing.status !== "unavailable") return existing;
        if (run.status !== "completed") return { status: "not-ready", note: "gh aw audit runs after the run completes" };
        const entry = { status: "collecting", at: new Date().toISOString() };
        this.audits.set(id, entry);
        this.auditQueue = this.auditQueue.then(() => this.runAudit(id, entry));
        return entry;
    }

    async runAudit(id, entry) {
        const file = join(this.dir, "audits", `${id}.json`);
        const cached = await readJsonFile(file);
        if (cached) {
            Object.assign(entry, { status: "ok", value: cached, at: (await stat(file)).mtime.toISOString() });
            return;
        }
        const out = join(this.dir, "gh-aw-audit");
        try {
            await mkdir(join(this.dir, "audits"), { recursive: true });
            const json = await ghJson(["aw", "audit", String(id), "--repo", this.repo, "--json", "-o", out], { timeout: GH_AW_TIMEOUT_MS, cwd: this.dir });
            const detectionFile = await findFile(join(out, `run-${id}`), "detection_result.json", 3);
            const value = slimAudit(json, detectionFile ? await readJsonFile(detectionFile) : null);
            await writeFile(file, JSON.stringify(value));
            Object.assign(entry, { status: "ok", value, at: new Date().toISOString() });
        } catch (error) {
            Object.assign(entry, { status: "unavailable", error: `gh aw audit: ${error.message}`, at: new Date().toISOString() });
        }
    }

    warmAudits(runs, config, workflows) {
        const start = deriveCycles(runs, config).at(-1).start;
        const ghAw = new Set((workflows ?? []).filter((w) => /\.lock\.ya?ml$/.test(w.path)).map((w) => w.name));
        runs.filter((r) => AGENTIC_KINDS.includes(kindOf(r, config)) && ghAw.has(r.workflowName) && r.status === "completed" && (!start || r.createdAt >= start))
            .slice(0, AUDIT_WARM_LIMIT)
            .forEach((r) => { if (!this.audits.has(r.databaseId)) this.requestAudit(r); });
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

    async assemble(force) {
        const { config, configSource, issues, prs, runs } = await this.fetchCore();
        const runList = runs.ok ? runs.value : [];
        const workflows = await this.workflows(force);
        const start = deriveCycles(runList, config).at(-1).start;
        const factory = runList.filter((r) => kindOf(r, config));
        const current = factory.filter((r) => AGENTIC_KINDS.includes(kindOf(r, config)) && (!start || r.createdAt >= start));
        const latestAssessment = factory.find((r) => kindOf(r, config) === "assessment");
        const jobRuns = [...new Set([...current.slice(0, JOB_FETCH_LIMIT), latestAssessment].filter(Boolean))];
        const [assessment, policy, tool, , , prFiles] = await Promise.all([
            this.assessment(runList, config, force),
            workflows.ok ? this.policySources(workflows.value, config, force) : workflows,
            this.assessmentTool(config),
            this.ensureJobs(jobRuns, force),
            prs.ok ? this.ensureCiAnnotations(prs.value, config) : null,
            prs.ok ? this.ensurePrFiles(prs.value, config, start) : {},
        ]);
        if (assessment.ok && assessment.value) assessment.value.tool = tool;
        const deprecations = assessment.ok && assessment.value ? await this.ensureDeprecations(assessment.value.json) : {};
        if (runs.ok && workflows.ok) {
            this.maybeCollectUsage(runList, workflows.value, config);
            if (!this.usagePromise) this.warmAudits(runList, config, workflows.value);
        }
        return {
            repo: this.repo,
            fetchedAt: new Date().toISOString(),
            config,
            configSource,
            issues, prs, runs,
            assessment,
            policy,
            prFiles,
            deprecations,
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
            ciAnnotations: Object.fromEntries(this.ciAnnotations),
            usage: { ...this.usage, collecting: Boolean(this.usagePromise) },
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
        const workflows = await this.workflows(false);
        const ghAw = workflows.ok && workflows.value.some((w) => w.name === run.workflowName && /\.lock\.ya?ml$/.test(w.path));
        const audit = AGENTIC_KINDS.includes(kindOf(run, raw.config)) && ghAw ? this.requestAudit(run) : null;
        return buildRunDetail(this.snapshot(raw), run.databaseId, audit && { ...audit });
    }

    // The only write the canvas performs: dispatch the reset workflow, which does
    // the actual work on GitHub and records every change in its run summary.
    // A dry run (the preview) changes nothing; the applied reset must follow a
    // completed, successful dry run (checked by the server).
    async dispatchReset({ dryRun, restartIntake }) {
        const config = (await this.repoConfig()).value;
        const ref = await this.defaultBranch();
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
