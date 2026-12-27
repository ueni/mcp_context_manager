const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ui = path.join(__dirname, "../ui");
const {text, findings, projectDetails, setup, start} = require(path.join(ui, "app.js"));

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

test("setup allows the internal health check and browser-normalized origins", () => {
    const input = {root: "/source", repository: "/source/project", state: "/state", port: "8765"};
    for (const port of ["8765", "80"]) {
        const output = setup({...input, port});
        const origins = ["localhost", "127.0.0.1"].map(host => new URL("http://" + host + ":" + port).origin).join(",");
        assert.ok(output["Environment file"].includes('MCP_HTTP_ALLOWED_ORIGINS="' + origins + '"'));
        assert.ok(output["systemd user unit"].includes('Environment="MCP_HTTP_ALLOWED_ORIGINS=' + origins + '"'));
        assert.ok(output["Docker Compose"].includes('MCP_HTTP_ALLOWED_ORIGINS: "' + origins + '"'));
        const hosts = output["Docker Compose"].match(/MCP_HTTP_ALLOWED_HOSTS: "([^"]+)"/)[1].split(",");
        for (const host of ["127.0.0.1:8000", "127.0.0.1:" + port, "localhost:" + port, "127.0.0.1", "localhost"])
            assert.ok(hosts.includes(host), host);
    }
});

// Minimal DOM fixture for exercising the actual polling and navigation handlers.
function operatorDocument() {
    const document = {activeElement: null, hidden: false, addEventListener() {}};
    class Element {
        constructor(tag) {
            this.ownerDocument = document;
            this.tagName = tag.toUpperCase();
            this.children = [];
            this.value = "";
            this.dataset = {};
            this.events = {};
            this.content = "";
        }
        get textContent() { return this.content + this.children.map(child => child.textContent).join(""); }
        set textContent(value) { this.content = String(value); this.replaceChildren(); }
        get options() { return this.children; }
        get selectedOptions() { return this.options.filter(option => option.value === this.value); }
        append(child) { this.children.push(child); }
        contains(node) { return this === node || this.children.some(child => child.contains(node)); }
        replaceChildren() {
            if (this.contains(document.activeElement)) document.activeElement = null;
            this.children = [];
        }
        querySelectorAll(selector) {
            const matches = node => selector === "details[open]" ? node.tagName === "DETAILS" && node.open : node.tagName === selector.toUpperCase();
            return this.children.flatMap(child => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
        }
        querySelector(selector) { return this.querySelectorAll(selector)[0]; }
        addEventListener(event, handler) { this.events[event] = handler; }
        setAttribute() {}
        removeAttribute() {}
        focus(options) { this.focusOptions = options; document.activeElement = this; }
    }
    const ids = Object.fromEntries(["diagnostics", "connection", "project", "catalogue-status", "project-status",
        "details", "control-project", "connect", "token", "usage", "setup-form", "overview", "projects", "control", "setup"]
        .map(id => [id, new Element(id === "project" ? "select" : "div")]));
    const views = ["overview", "projects", "control", "setup"].map(view => {
        const button = new Element("button");
        button.dataset.view = view;
        return button;
    });
    document.createElement = tag => new Element(tag);
    document.getElementById = id => ids[id];
    document.querySelectorAll = selector => selector === "[data-view]" ? views : [];
    return {document, ids, navigate: view => views.find(button => button.dataset.view === view).events.click()};
}

test("catalogue failure preserves navigation, health, diagnostics, project data and controls", async t => {
    const {document, ids, navigate} = operatorDocument();
    let fail = true;
    let version = "1";
    let refresh;
    const calls = [];
    t.mock.method(globalThis, "setInterval", callback => { refresh = callback; });
    t.mock.method(globalThis, "fetch", async (url, options) => {
        const response = data => ({ok: true, json: async () => data});
        if (url === "/healthz") return response({version, status: "ok"});
        if (url === "/v1/diagnostics") return response({version, bind_loopback: true, authentication: false, default_repository_present: true, missing_roots: 0});
        const args = JSON.parse(options.body).params.arguments;
        calls.push(args);
        if (args.mode === "projects" && fail) throw new Error("catalogue failed");
        const data = args.mode === "projects" ? {projects: [{project_id: "one", name: "One"}], total_count: 1}
            : args.mode === "monitor_usage" ? {enabled: true} : {};
        return response({result: {content: [{text: JSON.stringify(data)}]}});
    });
    await start(document);
    assert.match(ids.connection.textContent, /Connected · 1/);
    assert.match(ids.diagnostics.textContent, /catalogue failed/);
    assert.match(ids.diagnostics.textContent, /Unavailable/);
    assert.deepEqual(ids.project.options.map(option => option.value), ["", "default"]);
    fail = false;
    await refresh();
    await navigate("projects");
    ids.project.value = "project:one";
    await ids.project.events.change({target: ids.project});
    const oldOptions = ids.project.options;
    fail = true;
    version = "2";
    calls.length = 0;
    await refresh();
    assert.match(ids.connection.textContent, /Connected · 2/);
    assert.match(ids.diagnostics.textContent, /last known/);
    assert.match(ids["catalogue-status"].textContent, /catalogue failed/);
    assert.equal(ids.project.options, oldOptions);
    assert.equal(ids.project.value, "project:one");
    assert.ok(calls.some(args => args.mode === "index_status" && args.project_id === "one"));
    assert.match(ids["project-status"].textContent, /Updated/);
    await navigate("control");
    assert.equal(ids.usage.textContent, "Enabled");
    assert.match(ids["control-project"].textContent, /One/);
});

test("keyboard focus and expanded reports survive repeated polls", async t => {
    const {document, ids, navigate} = operatorDocument();
    let refresh;
    t.mock.method(globalThis, "setInterval", callback => { refresh = callback; });
    t.mock.method(globalThis, "fetch", async (url, options) => {
        const response = data => ({ok: true, json: async () => data});
        if (url === "/healthz") return response({version: "1", status: "ok"});
        if (url === "/v1/diagnostics") return response({bind_loopback: true, authentication: false, default_repository_present: true});
        const {mode} = JSON.parse(options.body).params.arguments;
        return response({result: {content: [{text: JSON.stringify(mode === "projects" ? {projects: []} : {})}]}});
    });
    await start(document);
    await navigate("projects");
    ids.project.value = "default";
    await ids.project.events.change({target: ids.project});
    const summaries = () => ids.details.querySelectorAll("summary");
    for (const index of [0, 1, 2]) {
        const summary = summaries()[index];
        const label = summary.textContent;
        const detail = ids.details.children[index].querySelector("details");
        detail.open = true;
        summary.focus();
        for (let poll = 0; poll < 2; poll++) {
            await refresh();
            assert.equal(document.activeElement, summaries()[index]);
            assert.equal(document.activeElement.textContent, label);
            assert.deepEqual(document.activeElement.focusOptions, {preventScroll: true});
            assert.equal(ids.details.children[index].querySelector("details").open, true);
        }
    }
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
