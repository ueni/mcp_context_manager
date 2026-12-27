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
        "details", "control-project", "connect", "token", "usage", "setup-form", "overview", "projects", "control", "setup", "browse", "browse-project", "browse-options", "browse-list", "browse-detail"]
        .map(id => [id, new Element(id === "project" ? "select" : "div")]));
    const views = ["overview", "projects", "control", "setup", "browse"].map(view => {
        const button = new Element("button");
        button.dataset.view = view;
        return button;
    });
    const browseViews = ["cache", "wiki", "tools"].map(view => {
        const button = new Element("button");
        button.dataset.browse = view;
        return button;
    });
    document.createElement = tag => new Element(tag);
    document.getElementById = id => ids[id];
    document.querySelectorAll = selector => selector === "[data-view]" ? views : selector === "[data-browse]" ? browseViews : [];
    return {document, ids, navigate: view => views.find(button => button.dataset.view === view).events.click(), browse: view => browseViews.find(button => button.dataset.browse === view).events.click()};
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

test("issue59 browse cache renders hostile previews and expiry as text", () => {
    const {renderCache, renderEntry} = require(path.join(ui, "app.js"));
    const {ids} = operatorDocument();
    const hostile = '<img src=x onerror=alert(1)>';
    renderCache(ids.details, {truncated: true, rows: [{key: hostile, type: "lookup", preview: hostile, size_chars: 20}]}, () => {});
    assert.match(ids.details.textContent, /List truncated/);
    assert.ok(ids.details.textContent.includes(hostile));
    assert.equal(ids.details.querySelectorAll("img").length, 0);
    renderEntry(ids.details, {found: false});
    assert.match(ids.details.textContent, /expired/);
    renderEntry(ids.details, {found: true, value: hostile.repeat(2000)});
    assert.match(ids.details.textContent, /Display truncated/);
});

test("issue59 wiki displays untrusted page and warning as text", () => {
    const {renderWiki, renderWikiPage} = require(path.join(ui, "app.js"));
    const {ids} = operatorDocument();
    const hostile = '<script>alert(1)</script>';
    renderWiki(ids.details, {truncated: true, results: [{title: hostile, project_id: hostile}]}, () => {});
    const reference = {kind: "wiki_source", project_id: "owner", source_id: "source", sha256: "hash"};
    let opened;
    renderWikiPage(ids.details, {page: {title: hostile, prompt_injection_signals: {detected: true},
        claims: [{text: hostile, citations: [{source_id: "source", location: {start_line: 2, end_line: 4}}]}],
        sources: [{id: "source", sha256: "hash"}]}, citation_references: [{id: "source", reference}],
        history: [{revision: "older"}]}, value => { opened = value; });
    ids.details.querySelectorAll("button").find(button => button.textContent.includes("Open citation")).events.click();
    assert.deepEqual(opened, {...reference, start_line: 2, end_line: 4});
    assert.match(ids.details.textContent, /older/);
    assert.ok(ids.details.textContent.includes(hostile));
    assert.match(ids.details.textContent, /List truncated/);
    assert.match(ids.details.textContent, /Warning: prompt-injection/);
    assert.equal(ids.details.querySelectorAll("script").length, 0);
});

test("issue59 tool tables cover nested optional and enumerated fields", () => {
    const {renderTools, parameterRows} = require(path.join(ui, "app.js"));
    const {ids} = operatorDocument();
    const hostile = '<svg onload=alert(1)>';
    const schema = {type: "object", required: ["outer"], properties: {
        outer: {type: "object", properties: {choice: {type: "string", enum: [hostile, "safe"], default: "safe"}}},
        nullable: {anyOf: [{type: "integer"}, {type: "null"}], default: null}
    }};
    assert.deepEqual(parameterRows(schema), [["outer", "object", "Yes", "—", "—"],
        ["outer.choice", "string", "No", '"safe"', JSON.stringify([hostile, "safe"])], ["nullable", "integer | null", "No", "null", "—"]]);
    renderTools(ids.details, {tools: [{name: hostile, description: hostile, inputSchema: schema}]}, {resources: [{name: hostile, uri: hostile}], nextCursor: "more"}, () => {});
    assert.ok(ids.details.textContent.includes(hostile));
    assert.match(ids.details.textContent, /List truncated/);
    assert.equal(ids.details.querySelectorAll("svg").length, 0);
    assert.equal(ids.details.querySelectorAll("td").length, 15);
});

test("issue59 browse uses selected project and loads entries and resources on demand", async t => {
    const {document, ids, navigate, browse} = operatorDocument();
    const calls = [];
    t.mock.method(globalThis, "setInterval", () => {});
    t.mock.method(globalThis, "fetch", async (url, options) => {
        const reply = data => ({ok: true, json: async () => data});
        if (url === "/healthz") return reply({status: "ok", version: "1"});
        if (url === "/v1/diagnostics") return reply({bind_loopback: true, default_repository_present: true});
        const message = JSON.parse(options.body);
        calls.push(message);
        assert.equal(options.headers["Mcp-Method"], message.method);
        if (message.method === "tools/list") return reply({result: {tools: []}});
        if (message.method === "resources/list") return reply({result: {resources: [{uri: "repo://summary", name: "Summary"}]}});
        if (message.method === "resources/read") return reply({result: {contents: [{text: "resource body"}]}});
        const args = message.params.arguments;
        let data = {};
        if (args.mode === "projects") data = {projects: [{project_id: "one", name: "One"}]};
        if (args.mode === "wiki") data = {generation: 2, chunk_count: 3, source_refresh: {status: "ready"}};
        if (args.mode === "wiki_search") data = {results: [{page_id: "topic", title: "Wiki topic", project_id: "owner"}]};
        if (args.mode === "wiki_get") data = {page: {title: "Opened wiki page"}};
        if (args.mode === "state_browser") {
            assert.equal(args.project_id, "one");
            assert.equal(args.state_source, "stored");
            data = args.state_key ? {found: false} : {rows: [{key: "pack:example", size_chars: 12}]};
        }
        return reply({result: {content: [{text: JSON.stringify(data)}]}});
    });
    await start(document);
    ids.project.value = "project:one";
    await ids.project.events.change({target: ids.project});
    await navigate("browse");
    assert.match(ids["browse-list"].textContent, /pack:example/);
    assert.ok(!calls.some(call => call.params.arguments?.state_key));
    await ids["browse-list"].querySelector("button").events.click();
    assert.match(ids["browse-detail"].textContent, /expired/);
    await browse("wiki");
    assert.match(ids["browse-options"].textContent, /ready/);
    const scope = ids["browse-options"].querySelector("select");
    scope.value = "all_authorized";
    await scope.events.change();
    assert.ok(calls.some(call => call.params.arguments?.wiki_scope === "all_authorized" && call.params.arguments.project_id === "one"));
    await ids["browse-list"].querySelector("button").events.click();
    assert.ok(calls.some(call => call.params.arguments?.mode === "wiki_get" && call.params.arguments.project_id === "owner"));
    assert.match(ids["browse-detail"].textContent, /Opened wiki page/);
    await browse("tools");
    assert.ok(!calls.some(call => call.method === "resources/read"));
    await ids["browse-list"].querySelector("button").events.click();
    assert.match(ids["browse-detail"].textContent, /resource body/);
});


test("issue59 retained expired continuation and server-truncated excerpt are visible", () => {
    const {renderEntry, renderWikiPage} = require(path.join(ui, "app.js"));
    const {ids} = operatorDocument();
    renderEntry(ids.details, {found: true, expired: true, value: {expires_at_unix_seconds: 1}});
    assert.match(ids.details.textContent, /Entry expired/);
    ids.details.replaceChildren();
    renderEntry(ids.details, {found: true, value: {expires_at_unix_seconds: 1}});
    assert.match(ids.details.textContent, /Entry expired/);
    ids.details.replaceChildren();
    renderWikiPage(ids.details, {status: "resolved", excerpt: "a".repeat(8000), truncated: true}, () => {});
    assert.match(ids.details.textContent, /Source excerpt truncated/);
});

test("issue59 a redacted archive with unmapped citation ranges never opens an unrelated excerpt", () => {
    const {renderWikiPage} = require(path.join(ui, "app.js"));
    const {ids} = operatorDocument();
    const reference = {kind: "wiki_source", source_id: "source", sha256: "redacted"};
    let opened = false;
    for (const location of [{start_byte: 9000, end_byte: 9100}, {start_line: 100, end_line: 102}]) {
        ids.details.replaceChildren();
        renderWikiPage(ids.details, {page: {claims: [{citations: [{source_id: "source", location}]}],
            sources: [{id: "source", sha256: "original"}]}, citation_references: [{id: "source", reference}]}, () => { opened = true; });
        assert.match(ids.details.textContent, /exact location unavailable in the redacted source/);
        assert.equal(ids.details.querySelectorAll("button").length, 0);
    }
    assert.equal(opened, false);
});
