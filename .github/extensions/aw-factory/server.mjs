// HTTP server shared by the Copilot canvas (extension.mjs) and the standalone
// preview (preview.mjs). It listens on loopback only and serves the page,
// /api/state, /api/run/<id>, and the two-step reset: /api/reset dispatches a
// dry run (action "preview") or, given a recent successful dry run and an
// explicit confirmation, the real reset (action "apply");
// /api/reset/preview/<id> returns the dry run's plan, and
// /api/reset/status/<id> the applied reset's status for the dialog's handoff.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { collectorFor } from "./data.mjs";
import { buildRunDetail, buildState } from "./model.mjs";

const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1024;
const RESET_CONFIRMATION = "reset";
const PREVIEW_MAX_AGE_MS = 30 * 60_000;
const pageUrl = new URL("./page.html", import.meta.url);

async function readJson(req) {
    let body = "";
    for await (const chunk of req) {
        body += chunk;
        if (body.length > MAX_BODY_BYTES) throw new Error("Request body too large");
    }
    return JSON.parse(body || "{}");
}

// Serves a labeled test fixture through the same model, for layout review and
// tests. Fixture mode never touches GitHub and cannot reset anything.
function fixtureSource(fixture) {
    const raw = { ...fixture.raw, fixture: fixture.label ?? "Test fixture" };
    return {
        state: async () => buildState(raw),
        runDetail: async (id) => buildRunDetail(raw, id, fixture.audits?.[id] ?? { status: "unavailable", error: "No audit in this fixture" }),
        dispatchReset: async () => { throw new Error("Reset is disabled for fixture data"); },
        resetPreview: async () => { throw new Error("Reset is disabled for fixture data"); },
        resetStatus: async () => { throw new Error("Reset is disabled for fixture data"); },
    };
}

function json(res, status, value) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(value));
}

export async function startServer({ repo, port = 0, fixture = null }) {
    const token = randomUUID();
    const source = fixture ? fixtureSource(fixture) : collectorFor(repo);
    const resetEnabled = !fixture;
    let allowedHosts = [];

    const server = createServer(async (req, res) => {
        try {
            // Loopback only, and reject other Host headers to block DNS rebinding.
            if (!allowedHosts.includes(req.headers.host)) {
                res.writeHead(403, { "Content-Type": "text/plain" }).end("Forbidden host");
                return;
            }
            const url = new URL(req.url, `http://${HOST}`);
            if (url.pathname === "/api/state") {
                json(res, 200, await source.state(url.searchParams.has("force")));
                return;
            }
            const runMatch = url.pathname.match(/^\/api\/run\/(\d+)$/);
            if (runMatch) {
                const detail = await source.runDetail(Number(runMatch[1]));
                if (!detail) json(res, 404, { error: "Run not found in the current view" });
                else json(res, 200, detail);
                return;
            }
            const previewMatch = url.pathname.match(/^\/api\/reset\/preview\/(\d+)$/);
            const statusMatch = url.pathname.match(/^\/api\/reset\/status\/(\d+)$/);
            if (url.pathname === "/api/reset" || previewMatch || statusMatch) {
                if (!resetEnabled || req.headers["x-aw-reset-token"] !== token || (previewMatch || statusMatch ? req.method !== "GET" : req.method !== "POST")) {
                    res.writeHead(403, { "Content-Type": "text/plain" }).end("Forbidden");
                    return;
                }
                if (previewMatch) {
                    json(res, 200, await source.resetPreview(Number(previewMatch[1])));
                    return;
                }
                if (statusMatch) {
                    json(res, 200, await source.resetStatus(Number(statusMatch[1])));
                    return;
                }
                const body = await readJson(req);
                if (body.action === "preview") {
                    json(res, 202, await source.dispatchReset({ dryRun: true, restartIntake: false }));
                    return;
                }
                if (body.action !== "apply" || body.confirm !== RESET_CONFIRMATION) {
                    res.writeHead(400, { "Content-Type": "text/plain" }).end("Confirmation required");
                    return;
                }
                // Applying requires a recent, successful dry run of the same reset workflow.
                const preview = Number.isInteger(body.previewRunId) ? await source.resetPreview(body.previewRunId) : null;
                if (!preview?.dryRun || preview.conclusion !== "success" || !preview.plan || Date.now() - Date.parse(preview.updatedAt) > PREVIEW_MAX_AGE_MS) {
                    res.writeHead(409, { "Content-Type": "text/plain" }).end("Preview the reset first: a successful dry run from the last 30 minutes is required");
                    return;
                }
                json(res, 202, await source.dispatchReset({ dryRun: false, restartIntake: body.restartIntake === true }));
                return;
            }
            if (url.pathname === "/") {
                const page = (await readFile(pageUrl, "utf8"))
                    .replace("__RESET_TOKEN__", resetEnabled ? token : "")
                    .replace("__RESET_ENABLED__", String(resetEnabled));
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
                res.end(page);
                return;
            }
            res.writeHead(404).end();
        } catch (error) {
            res.writeHead(500, { "Content-Type": "text/plain" }).end(String(error?.message ?? error));
        }
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, HOST, resolve);
    });
    const actualPort = server.address().port;
    allowedHosts = [`${HOST}:${actualPort}`, `localhost:${actualPort}`];
    return {
        server,
        repo,
        url: `http://${HOST}:${actualPort}/`,
        close: () => new Promise((resolve) => server.close(() => resolve())),
    };
}
