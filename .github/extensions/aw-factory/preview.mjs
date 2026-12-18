#!/usr/bin/env node
// Standalone preview of the Agentic Workflow Factory canvas: serves the same
// page and /api/state outside the Copilot app, on loopback only, for
// screenshots and customer demos. Requires an authenticated gh CLI with the
// gh-aw extension. Usage:
//   node .github/extensions/aw-factory/preview.mjs [--repo owner/repo] [--port 4317]
//   node .github/extensions/aw-factory/preview.mjs --fixture .github/extensions/aw-factory/tests/fixtures/parallel-stack.mjs
// Fixture mode serves labeled synthetic test data for layout review; it never
// contacts GitHub and the page shows a permanent "Fixture data" notice.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_REPO } from "./data.mjs";
import { startServer } from "./server.mjs";

const REPO_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

const { values } = parseArgs({
    options: {
        repo: { type: "string", default: DEFAULT_REPO },
        port: { type: "string", default: "4317" },
        fixture: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
    },
});

if (values.help) {
    console.log("Usage: node preview.mjs [--repo owner/repo] [--port 4317] [--fixture path/to/fixture.mjs|.json]");
    process.exit(0);
}
if (!REPO_PATTERN.test(values.repo)) {
    console.error(`Invalid --repo "${values.repo}". Expected owner/repo.`);
    process.exit(2);
}
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid --port "${values.port}".`);
    process.exit(2);
}

async function loadFixture(path) {
    const full = resolve(path);
    if (/\.m?js$/i.test(full)) return (await import(pathToFileURL(full).href)).default;
    return JSON.parse(await readFile(full, "utf8"));
}

const fixture = values.fixture ? await loadFixture(values.fixture) : null;
const instance = await startServer({ repo: values.repo, port, fixture });
console.log(fixture
    ? `Agentic Workflow Factory preview (FIXTURE: ${fixture.label ?? values.fixture}) at ${instance.url}`
    : `Agentic Workflow Factory preview for ${values.repo} at ${instance.url}`);
console.log("Loopback only. Press Ctrl+C to stop.");

const stop = async () => {
    await instance.close();
    process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
