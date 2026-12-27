"use strict";

function text(parent, tag, value) {
    const element = parent.ownerDocument.createElement(tag);
    element.textContent = String(value);
    parent.append(element);
    return element;
}

function fields(parent, entries) {
    const list = text(parent, "dl", "");
    for (const [label, value] of entries) {
        text(list, "dt", label);
        text(list, "dd", value ?? "Unavailable");
    }
}

function panel(parent, title, payload, summary, open = false) {
    const article = text(parent, "article", "");
    text(article, "h3", title);
    if (payload.error) {
        text(article, "p", "Error: " + payload.error);
    } else {
        fields(article, summary);
        const detail = text(article, "details", "");
        detail.open = open;
        text(detail, "summary", "Full " + title.toLowerCase());
        text(detail, "pre", JSON.stringify(payload, null, 2));
    }
    return article;
}

function findings(config, watcher) {
    const result = [];
    if (!config.bind_loopback && !config.authentication)
        result.push(["Critical", "The server listens beyond loopback without authentication.", "Bind to loopback or configure bearer authentication."]);
    if (config.missing_roots)
        result.push(["Warning", config.missing_roots + " allowed roots are missing.", "Check the root directories and container mappings."]);
    if (!config.default_repository_present)
        result.push(["Critical", "The default repository is missing.", "Check REPO_PATH and restore the directory."]);
    if (watcher && watcher.status === "failed")
        result.push(["Warning", "The selected project's watcher failed.", "Check filesystem access and watcher limits, then refresh the index."]);
    return result;
}

async function projectDetails(admin, projectId) {
    const modes = ["index_status", "cache_stats", "measurement_report"];
    return Promise.all(modes.map(async mode => {
        try {
            return { mode, data: await admin(mode, projectId === null ? {} : { project_id: projectId }) };
        } catch (error) {
            return { mode, error: String(error.message || error) };
        }
    }));
}

function setup({root, repository, port, state}) {
    for (const path of [root, repository, state]) {
        if (!path.startsWith("/") || /[\x00-\x1f\x7f]/.test(path) || path.split("/").some(part => part === ".." || part === "."))
            throw new Error("Use absolute paths without control characters or dot segments.");
    }
    if (/[,=:]/.test(root) || root.trim() !== root)
        throw new Error("Repository folder cannot contain root-list or mapping separators or trailing whitespace.");
    root = root.replace(/\/+$/, "") || "/";
    if (repository !== root && !repository.startsWith(root === "/" ? "/" : root + "/"))
        throw new Error("Default repository must be inside the repository folder.");
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
        throw new Error("Port must be an integer from 1 to 65535.");
    port = String(Number(port));
    const originPort = port === "80" ? "" : ":" + port;
    const origins = ["localhost", "127.0.0.1"].map(host => "http://" + host + originPort).join(",");
    const env = {
        MCP_TRANSPORT: "streamable-http", HOST: "127.0.0.1", PORT: port,
        REPO_PATH: repository, MCP_CONTEXT_ALLOWED_ROOTS: root,
        MCP_CONTEXT_STATE_DIR: state, MCP_HTTP_WEB_UI: "1", MCP_HTTP_ALLOWED_ORIGINS: origins
    };
    const quote = value => '"' + value.replace(/[\\"$]/g, c => "\\" + c) + '"';
    const unitQuote = value => '"' + value.replace(/[\\"]/g, c => "\\" + c).replace(/%/g, "%%") + '"';
    const yaml = value => JSON.stringify(value.replace(/\$/g, "$$$$"));
    const relative = repository.slice(root.length).replace(/^\/+/, "");
    const containerEnv = {...env, HOST: "0.0.0.0", PORT: "8000", REPO_PATH: "/workspace-roots" + (relative ? "/" + relative : ""),
        MCP_CONTEXT_ROOT_MAPPINGS: root + "=/workspace-roots", MCP_CONTEXT_STATE_DIR: "/state",
        MCP_HTTP_ALLOWED_HOSTS: [...new Set(["localhost", "127.0.0.1", "localhost:" + port, "127.0.0.1:" + port, "127.0.0.1:8000"])].join(",")};
    const url = "http://127.0.0.1:" + port + "/mcp";
    return {
        "Environment file": Object.entries(env).map(([k,v]) => k + "=" + quote(v)).join("\n"),
        "systemd user unit": "[Unit]\nDescription=Context manager\n[Service]\nExecStart=mcp-context-manager\n" +
            Object.entries(env).map(([k,v]) => "Environment=" + unitQuote(k + "=" + v)).join("\n") + "\n[Install]\nWantedBy=default.target",
        "Docker Compose": "services:\n  context:\n    image: mcp-context-manager:local\n    environment:\n" +
            Object.entries(containerEnv).map(([k,v]) => "      " + k + ": " + yaml(v)).join("\n") +
            "\n    ports:\n      - " + yaml("127.0.0.1:" + port + ":8000") +
            "\n    volumes:\n      - type: bind\n        source: " + yaml(root) + "\n        target: /workspace-roots\n        read_only: true\n      - type: bind\n        source: " + yaml(state) + "\n        target: /state",
        "Codex": "[mcp_servers.mcp-context-manager]\nurl = " + JSON.stringify(url),
        "Claude Code": "claude mcp add --transport http mcp-context-manager " + url,
        "Generic MCP client": JSON.stringify({mcpServers: {"mcp-context-manager": {type: "http", url}}}, null, 2)
    };
}

function start(document) {
    const byId = id => document.getElementById(id);
    let token = "", config, watcher, catalogue, busy = false, acting = false, selected = "", view = "overview", sequence = 0;
    const selector = () => selected === "default" ? {} : {project_id: selected.slice(8)};
    async function request(path, options = {}) {
        const headers = {...options.headers};
        if (token) headers.Authorization = "Bearer " + token;
        const response = await fetch(path, {...options, headers, cache: "no-store", credentials: "omit", redirect: "error"});
        if (response.status === 401) throw new Error("Authentication required. Enter the bearer token and connect.");
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.json();
    }
    async function admin(mode, args = {}) {
        const version = "2026-07-28";
        const result = await request("/mcp", {
            method: "POST",
            headers: {"Content-Type": "application/json", Accept: "application/json, text/event-stream",
                "MCP-Protocol-Version": version, "Mcp-Method": "tools/call", "Mcp-Name": "context_admin"},
            body: JSON.stringify({jsonrpc: "2.0", id: ++sequence, method: "tools/call", params: {
                name: "context_admin", arguments: {mode, ...args},
                _meta: {"io.modelcontextprotocol/protocolVersion": version,
                    "io.modelcontextprotocol/clientInfo": {name: "operator-ui", version: "1.0"},
                    "io.modelcontextprotocol/clientCapabilities": {}}
            }})
        });
        if (result.error || result.result?.isError) throw new Error(result.error?.message || result.result.content?.[0]?.text || "Tool failed");
        return JSON.parse(result.result.content[0].text);
    }
    function overview(health, catalogueError) {
        const el = byId("diagnostics");
        el.replaceChildren();
        const article = text(el, "article", "");
        text(article, "h3", "Server");
        const facts = [
            ["Version", config.version], ["Health", health.status], ["Transport", config.transport],
            ["Discovered projects", catalogue ? (catalogue.total_count ?? catalogue.projects.length) + (catalogueError ? " (last known)" : "") : "Unavailable"],
            ["Bind", config.bind_loopback ? "Loopback" : "Non-loopback"],
            ["Authentication", config.authentication ? "Enabled" : "Disabled"],
            ["Allowed roots", config.allowed_roots], ["Missing roots", config.missing_roots],
            ["Default repository", config.default_repository_present ? "Present" : "Missing"],
            ["Blocking concurrency", config.blocking_concurrency],
            ["Request timeout", config.request_timeout_secs + " seconds"],
            ["Cancellation grace", config.cancellation_grace_secs + " seconds"]
        ];
        fields(article, facts);
        const list = findings(config, watcher);
        if (catalogueError) list.push(["Warning", "Project catalogue unavailable: " + catalogueError, "Check server logs and retry."]);
        if (!list.length) text(el, "p", "No configuration findings.");
        for (const [severity, explanation, action] of list) {
            const item = text(el, "p", severity + " · " + explanation + " " + action);
            item.className = "finding";
        }
    }
    function controls() {
        byId("control-project").textContent = selected ? "Selected project: " + byId("project").selectedOptions[0]?.textContent : "Select a project in Projects.";
        for (const button of document.querySelectorAll("[data-mode]"))
            button.disabled = acting || (!selected && button.dataset.mode !== "monitor_usage");
    }
    async function refresh() {
        if (busy || document.hidden) return;
        busy = true;
        try {
            const [health, diagnostics, projects] = await Promise.all([
                request("/healthz"), request("/v1/diagnostics"),
                admin("projects", {max_entries: 1000}).then(data => ({data}), error => ({error: String(error.message || error)}))
            ]);
            config = diagnostics;
            byId("connection").textContent = "Connected · " + health.version;
            if (projects.data) catalogue = projects.data;
            const select = byId("project");
            const options = [["", "Select a project"], ["default", "Configured default repository"],
                ...(catalogue?.projects ?? []).map(project => ["project:" + project.project_id, project.name + " (" + project.project_id + ")"])];
            if (JSON.stringify(options) !== JSON.stringify(Array.from(select.options, option => [option.value, option.textContent]))) {
                select.replaceChildren();
                for (const [value, label] of options) text(select, "option", label).value = value;
                select.value = selected;
                selected = select.value;
            }
            byId("catalogue-status").textContent = projects.error ? "Project catalogue unavailable: " + projects.error + (catalogue ? " (showing last known projects)" : "") : "";
            controls();
            if (view === "projects" && selected) {
                const id = selected;
                byId("project-status").textContent = "Loading project…";
                const details = await projectDetails(admin, selector().project_id ?? null);
                if (id === selected) {
                    const el = byId("details");
                    const open = new Set(Array.from(el.querySelectorAll("details[open]"), detail => detail.querySelector("summary").textContent));
                    const active = document.activeElement;
                    const focusedSummary = el.contains(active) && active.tagName === "SUMMARY" ? active.textContent : null;
                    el.replaceChildren();
                    const card = (title, payload, summary = []) => panel(el, title, payload, summary, open.has("Full " + title.toLowerCase()));
                    for (const item of details) {
                        if (item.error) card(item.mode, {error: item.error});
                        else if (item.mode === "measurement_report") {
                            const metrics = item.data.metrics ?? {};
                            const freshness = metrics.index_freshness ?? {};
                            const matrix = item.data.matrix ?? {};
                            card("Freshness and watcher", freshness, [
                                ["Generation", freshness.generation], ["Dirty", freshness.dirty],
                                ["Watcher status", freshness.watcher?.status], ["Backend", freshness.watcher?.backend],
                                ["Failure", freshness.watcher?.failure], ["Refreshes", freshness.refreshes]
                            ]);
                            card("Metrics", metrics, [
                                ["Requests", metrics.requests?.total], ["Context packs", metrics.requests?.by_operation?.context_pack?.count],
                                ["Lookup cache hits", metrics.cache?.lookup?.hits], ["File cache hits", metrics.cache?.file?.hits],
                                ["Estimated tokens saved", metrics.tokens?.context_pack?.saved_tokens_est],
                                ["Continuation reuses", metrics.continuation?.reuses]
                            ]);
                            card("Measurement matrix", matrix, (matrix.checks ?? []).map(check => [
                                check.key, check.status + " · " + (check.current ?? "Unavailable") + " " + check.operator + " " + check.target
                            ]));
                        } else if (item.mode === "index_status") {
                            card("Index status", item.data, [
                                ["Available", item.data.index_available], ["Files", item.data.file_count],
                                ["Symbols", item.data.symbol_count], ["Chunks", item.data.import_count],
                                ["Search mode", item.data.search_mode]
                            ]);
                        } else {
                            card("Cache statistics", item.data, Object.entries(item.data.namespaces ?? {}).map(([name, stats]) => [
                                name, stats.entries + " entries" + (stats.bytes === undefined ? "" : " · " + stats.bytes + " bytes")
                            ]));
                        }
                    }
                    if (focusedSummary !== null) {
                        const replacement = Array.from(el.querySelectorAll("summary")).find(summary => summary.textContent === focusedSummary);
                        (replacement ?? byId("project")).focus({preventScroll: true});
                    }
                    watcher = details[2].data?.metrics?.index_freshness?.watcher;
                    byId("project-status").textContent = details.some(item => item.error) ? "Some project data failed to load." : "Updated " + new Date().toLocaleTimeString();
                }
            } else if (view === "projects") {
                byId("details").replaceChildren();
                byId("project-status").textContent = catalogue?.projects.length || projects.error ? "Select a project." : "No discovered projects. Select the configured default repository.";
            }
            overview(health, projects.error);
            if (view === "control") {
                try { byId("usage").textContent = (await admin("monitor_usage", {action: "status"})).enabled ? "Enabled" : "Disabled"; }
                catch (error) { byId("usage").textContent = error.message; }
            }
        } catch (error) {
            byId("connection").textContent = (navigator.onLine ? "Connection error: " : "Offline: ") + error.message;
        } finally { busy = false; }
    }
    byId("connect").addEventListener("click", () => {
        token = byId("token").value;
        byId("token").value = "";
        refresh();
    });
    for (const button of document.querySelectorAll("[data-view]")) button.addEventListener("click", () => {
        view = button.dataset.view;
        for (const nav of document.querySelectorAll("[data-view]")) {
            byId(nav.dataset.view).hidden = nav !== button;
            if (nav === button) nav.setAttribute("aria-current", "page");
            else nav.removeAttribute("aria-current");
        }
        return refresh();
    });
    byId("project").addEventListener("change", event => {
        selected = event.target.value;
        watcher = undefined;
        byId("details").replaceChildren();
        controls();
        return refresh();
    });
    for (const button of document.querySelectorAll("[data-mode]")) button.addEventListener("click", async () => {
        const {mode, action} = button.dataset;
        if ((mode === "cache_prune" || action === "enable") && !confirm("Run " + button.textContent + "?")) return;
        acting = true;
        controls();
        const result = byId("action-result");
        result.textContent = "Running " + button.textContent + "…";
        try {
            const args = mode === "monitor_usage" ? {} : selector();
            if (action) args.action = action;
            result.textContent = JSON.stringify(await admin(mode, args), null, 2);
        } catch (error) { result.textContent = "Error: " + error.message; }
        finally { acting = false; controls(); refresh(); }
    });
    byId("setup-form").addEventListener("submit", event => {
        event.preventDefault();
        const parent = byId("outputs");
        parent.replaceChildren();
        try {
            const outputs = setup(Object.fromEntries(new FormData(event.target)));
            for (const [name, value] of Object.entries(outputs)) {
                const article = text(parent, "article", "");
                text(article, "h3", name);
                text(article, "pre", value);
                text(article, "button", "Copy " + name).addEventListener("click", async () => {
                    try { await navigator.clipboard.writeText(value); byId("setup-status").textContent = "Copied " + name; }
                    catch (error) { byId("setup-status").textContent = "Copy failed: " + error.message; }
                });
            }
            byId("setup-status").textContent = "Configuration generated.";
        } catch (error) { byId("setup-status").textContent = error.message; }
    });
    controls();
    document.addEventListener("visibilitychange", refresh);
    setInterval(refresh, 5000);
    return refresh();
}
if (typeof module !== "undefined") module.exports = {text, findings, projectDetails, setup, start};
if (typeof document !== "undefined") start(document);
