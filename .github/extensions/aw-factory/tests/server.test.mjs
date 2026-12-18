// The reset endpoints refuse every request that could dispatch a reset without
// the page's token, and refuse everything in fixture mode. No request here
// reaches GitHub: each one is rejected before the server calls gh.
import { test } from "node:test";
import assert from "node:assert/strict";
import fixture from "./fixtures/security-cycle.mjs";
import { startServer } from "../server.mjs";

async function withServer(options, fn) {
    const srv = await startServer(options);
    try {
        const page = await (await fetch(srv.url)).text();
        const token = /const RESET_TOKEN = "([^"]*)"/.exec(page)[1];
        const enabled = /const RESET_ENABLED = "([^"]*)" === "true"/.exec(page)[1];
        const post = (body, headers = {}) => fetch(new URL("api/reset", srv.url), {
            method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
        });
        await fn({ srv, token, enabled, post });
    } finally {
        await srv.close();
    }
}

test("fixture mode serves no reset token and refuses every reset request", async () => {
    await withServer({ fixture }, async ({ srv, token, enabled, post }) => {
        assert.equal(token, "");
        assert.equal(enabled, "false");
        assert.equal((await post({ action: "preview" })).status, 403);
        assert.equal((await post({ action: "preview" }, { "X-AW-Reset-Token": "" })).status, 403);
        assert.equal((await fetch(new URL("api/reset/preview/1", srv.url))).status, 403);
    });
});

test("live mode requires the page's token and an explicit confirmation before it dispatches", async () => {
    await withServer({ repo: "spboyer/juice-shop-aw-demo" }, async ({ srv, token, enabled, post }) => {
        assert.equal(enabled, "true");
        assert.match(token, /^[0-9a-f-]{36}$/);
        assert.equal((await post({ action: "preview" })).status, 403, "no token");
        assert.equal((await post({ action: "preview" }, { "X-AW-Reset-Token": "wrong" })).status, 403, "wrong token");
        const status = await fetch(new URL("api/reset/status/1", srv.url), { headers: { "X-AW-Reset-Token": "wrong" } });
        assert.equal(status.status, 403);
        const viaGet = await fetch(new URL("api/reset", srv.url), { headers: { "X-AW-Reset-Token": token } });
        assert.equal(viaGet.status, 403, "dispatch is POST only");
        const unconfirmed = await post({ action: "apply", previewRunId: 1 }, { "X-AW-Reset-Token": token });
        assert.equal(unconfirmed.status, 400);
    });
});
