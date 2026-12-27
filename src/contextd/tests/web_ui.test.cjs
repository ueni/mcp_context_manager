const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ui = path.join(__dirname, "../ui");
const {text, findings, projectDetails, setup} = require(path.join(ui, "app.js"));

test("hostile strings remain text", () => {
    const parent = {ownerDocument: {createElement: tag => ({tag})}, append(element) { this.child = element; }};
    const hostile = '<img src=x onerror=alert(1)>';
    text(parent, "p", hostile);
    assert.deepEqual(parent.child, {tag: "p", textContent: hostile});
});

test("configuration and watcher findings", () => {
    assert.equal(findings({bind_loopback: true, authentication: false, default_repository_present: true, missing_roots: 0}).length, 0);
    const result = findings({bind_loopback: false, authentication: false, default_repository_present: false, missing_roots: 1}, {status: "failed"});
    assert.equal(result.length, 4);
    assert.ok(result.every(row => row.length === 3));
});

test("a failing project has isolated errors", async () => {
    const admin = async (mode, args) => {
        if (args.project_id === "bad") throw new Error("failed");
        return {mode};
    };
    assert.ok((await projectDetails(admin, "bad")).every(item => item.error === "failed"));
    assert.ok((await projectDetails(admin, "good")).every(item => item.data));
});

test("setup quotes special paths and validates every output together", () => {
    const root = '/home/a b"\'$%';
    const input = {root, repository: root + "/repo", state: root + "/state", port: "8765"};
    const output = setup(input);
    assert.equal(Object.keys(output).length, 6);
    assert.ok(output["Environment file"].includes('a b\\"\'\\$%'));
    assert.ok(output["systemd user unit"].includes('a b\\"\'$%%'));
    assert.ok(output["Docker Compose"].includes('a b\\"\'$$%'));
    for (const name of ["Codex", "Claude Code", "Generic MCP client"])
        assert.ok(output[name].includes("http://127.0.0.1:8765/mcp"));
    for (const port of ["0", "65536", "1.5", "1e2", "abc", "8000\n"])
        assert.throws(() => setup({...input, port}));
    for (const field of ["root", "repository", "state"])
        assert.throws(() => setup({...input, [field]: input[field] + "\n"}));
});

test("assets only load local files and forbid executable markup", () => {
    for (const file of ["index.html", "app.js", "style.css"]) {
        const content = fs.readFileSync(path.join(ui, file), "utf8");
        assert.doesNotMatch(content, /\b(innerHTML|eval)\b|<style\b|\bstyle\s*=|<script(?!\s+src="\/ui\/app\.js")/i);
        if (file === "index.html") assert.doesNotMatch(content, /\son\w+\s*=/i);
        assert.doesNotMatch(content, /(?:fetch|importScripts)\s*\(\s*["'](?:https?:)?\/\//i);
        assert.doesNotMatch(content, /(?:src|href)\s*=\s*["'](?:https?:)?\/\/|url\s*\(\s*["']?(?:https?:)?\/\/|@import/i);
    }
});
