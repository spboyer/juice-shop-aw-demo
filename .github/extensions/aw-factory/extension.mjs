// Agentic Workflow Factory canvas: a read-only operations view over the security
// factory (open code scanning and Dependabot alerts, gh-aw intake, Autofix and
// Copilot cloud agent fixes, CI and PR-size gates, merges and fixed alerts), read
// live from GitHub and gh-aw. The same page runs outside the app via preview.mjs.
import { joinSession, createCanvas } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };
import { DEFAULT_REPO, collectorFor } from "./data.mjs";
import { startServer } from "./server.mjs";

const servers = new Map(); // instanceId -> { close, url, repo }

const actionHandlers = {
    refresh: async (ctx) => {
        const repo = servers.get(ctx.instanceId)?.repo ?? DEFAULT_REPO;
        const state = await collectorFor(repo).state(true);
        return {
            repo,
            fetchedAt: state.fetchedAt,
            overall: state.overall,
            headline: state.summary.headline,
            cycle: { id: state.cycle.id, start: state.cycle.start },
            now: state.narrative.now.map((n) => n.text),
            next: state.narrative.next,
            needsYou: state.summary.needsYou.entries.map((n) => ({ text: n.text, url: n.url })),
            alerts: {
                openCodeScanning: state.alerts.open.codeScanning.total,
                openDependabot: state.alerts.open.dependabot.total,
                cycle: state.alerts.cycle.total,
                fixedThisCycle: state.alerts.cycle.fixed,
            },
            usage: { aic: state.usage.total.aic, tokens: state.usage.total.tokens, measuredRuns: state.usage.total.measured, runs: state.usage.total.runs },
            stations: state.stations.map((s) => ({ id: s.id, status: s.status, wip: s.wip, text: s.statusText })),
            errors: state.errors,
        };
    },
};

const [declaration] = manifest.canvases;

await joinSession({
    canvases: { definitions: [
        createCanvas({
            ...declaration,
            actions: declaration.actions?.map((action) => ({ ...action, handler: actionHandlers[action.name] })),
            open: async (ctx) => {
                const repo = ctx.input?.repo ?? DEFAULT_REPO;
                let entry = servers.get(ctx.instanceId);
                if (entry && entry.repo !== repo) {
                    await entry.close();
                    entry = undefined;
                }
                if (!entry) {
                    entry = await startServer({ repo });
                    servers.set(ctx.instanceId, entry);
                }
                return { title: `${declaration.displayName} · ${repo}`, url: entry.url };
            },
            onClose: async (ctx) => {
                const entry = servers.get(ctx.instanceId);
                if (entry) {
                    servers.delete(ctx.instanceId);
                    await entry.close();
                }
            },
        }),
    ] },
});
