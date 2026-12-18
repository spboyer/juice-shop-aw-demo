// HTTP server shared by the Copilot canvas (extension.mjs) and the standalone
// preview (preview.mjs). It listens on loopback only and is read-only: it serves
// the page, /api/state and /api/run/<id>.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { collectorFor } from "./data.mjs";
import { buildRunDetail, buildState } from "./model.mjs";

const HOST = "127.0.0.1";
const pageUrl = new URL("./page.html", import.meta.url);

// Serves a labeled test fixture through the same model, for layout review and
// tests. Fixture mode never touches GitHub.
function fixtureSource(fixture) {
    const raw = { ...fixture.raw, fixture: fixture.label ?? "Test fixture" };
    return {
        state: async () => buildState(raw),
        runDetail: async (id) => buildRunDetail(raw, id),
    };
}

function json(res, status, value) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(value));
}

export async function startServer({ repo, port = 0, fixture = null }) {
    const source = fixture ? fixtureSource(fixture) : collectorFor(repo);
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
            if (url.pathname === "/") {
                const page = await readFile(pageUrl, "utf8");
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
