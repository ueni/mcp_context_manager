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

const browseLimit = 100;

function boundedText(parent, tag, value) {
    const content = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "";
    text(parent, tag, content.length > 20000 ? content.slice(0, 20000) + "\n[Display truncated]" : content);
}

function listNotice(parent, rows, truncated) {
    if (!rows.length) text(parent, "p", "No matching entries.");
    if (truncated || rows.length > browseLimit) text(parent, "p", "List truncated. More entries may exist.");
}

function renderCache(parent, payload, open, filter = "", sort = "age") {
    const rows = (payload.rows ?? []).filter(row => JSON.stringify(row).toLowerCase().includes(filter.toLowerCase()));
    const age = row => row.age_ms ?? (row.updated_at || row.created_at ? Date.now() - Date.parse(row.updated_at ?? row.created_at) : Infinity);
    rows.sort((a, b) => sort === "size" ? b.size_chars - a.size_chars : age(a) - age(b));
    listNotice(parent, rows, payload.truncated);
    for (const row of rows.slice(0, browseLimit)) {
        const article = text(parent, "article", "");
        text(article, "button", row.key).addEventListener("click", () => open(row));
        const facts = [["Type", row.type ?? row.namespace ?? row.schema], ["Size", row.size_chars + " bytes"]];
        if (row.type !== "file") facts.push(["Age", row.age_ms == null ? row.updated_at ?? row.created_at : Math.round(row.age_ms / 1000) + " s"],
            ["Remaining lifetime", row.remaining_ms == null ? row.expires_at ?? (row.type === "git_diff" ? "No time-based expiry" : null) : Math.round(row.remaining_ms / 1000) + " s"]);
        fields(article, facts);
        boundedText(article, "pre", row.preview ?? "");
    }
}

function renderEntry(parent, result) {
    if (!result.found) text(parent, "p", "Entry expired or no longer cached.");
    else {
        const expiry = result.value?.expires_at_unix_seconds != null ? result.value.expires_at_unix_seconds * 1000 : Date.parse(result.value?.expires_at);
        if (result.expired || expiry <= Date.now()) text(parent, "p", "Entry expired.");
        boundedText(parent, "pre", result.value);
    }
}

function renderWiki(parent, result, open) {
    const rows = result.results ?? [];
    listNotice(parent, rows, result.truncated);
    for (const row of rows.slice(0, browseLimit)) {
        const article = text(parent, "article", "");
        text(article, "button", row.title ?? row.page_id).addEventListener("click", () => open(row));
        fields(article, [["Owner", row.project_id], ["Status / freshness", row.source_status]]);
        boundedText(article, "p", row.summary ?? "");
    }
}

function renderWikiPage(parent, result, resolve) {
    const page = result.page ?? result.content ?? result;
    if (result.status === "missing") return text(parent, "p", "Page or source expired or no longer available.");
    if (page.prompt_injection_signals?.detected || result.prompt_injection_signals?.detected)
        text(parent, "p", "Warning: prompt-injection signal detected in this content.").className = "finding";
    text(parent, "h3", page.title ?? result.source?.title ?? "Wiki detail");
    fields(parent, [["Project", result.project_id ?? page.project_id ?? result.reference?.project_id], ["Revision", result.revision ?? result.source?.sha256], ["Status", result.source_status ?? result.status]]);
    if (result.excerpt !== undefined) {
        boundedText(parent, "pre", result.excerpt);
        if (result.truncated) text(parent, "p", "Source excerpt truncated.");
        return;
    }
    boundedText(parent, "p", page.summary ?? "");
    text(parent, "h4", "Claims");
    if (!(page.claims ?? []).length) text(parent, "p", "No claims.");
    for (const claim of (page.claims ?? []).slice(0, browseLimit)) {
        const article = text(parent, "article", "");
        text(article, "p", claim.status ?? "Unverified");
        boundedText(article, "p", claim.text ?? "");
        if ((claim.citations ?? []).length > browseLimit) text(article, "p", "Citation list truncated.");
        for (const citation of (claim.citations ?? []).slice(0, browseLimit)) {
            const source = (page.sources ?? []).find(source => (source.id ?? source.source_id) === citation.source_id);
            const reference = {...(result.citation_references ?? []).find(row => row.id === citation.source_id)?.reference};
            if (!source?.sha256 || !reference.kind) {
                text(article, "p", "Citation " + citation.source_id + " (source unavailable)");
                continue;
            }
            const location = citation.location ?? source.location;
            const rangeKeys = ["start_line", "end_line", "start_byte", "end_byte"];
            if (source.sha256 !== reference.sha256 && rangeKeys.some(key => location?.[key] != null)) {
                text(article, "p", "Citation " + citation.source_id + ": exact location unavailable in the redacted source.");
                boundedText(article, "p", location);
                continue;
            }
            for (const key of rangeKeys)
                if (location?.[key] != null) reference[key] = location[key];
            text(article, "button", "Open citation " + citation.source_id).addEventListener("click", () => resolve(reference));
            if (citation.location) boundedText(article, "p", citation.location);
        }
    }
    if ((page.claims ?? []).length > browseLimit) text(parent, "p", "Claim list truncated.");
    text(parent, "h4", "Revision history");
    if (!(result.history ?? []).length) text(parent, "p", "No revision history available.");
    listNotice(parent, result.history ?? [], result.history_truncated);
    for (const revision of (result.history ?? []).slice(0, browseLimit))
        fields(parent, [["Revision", revision.revision], ["Updated", revision.updated_at]]);
    const raw = text(parent, "details", "");
    text(raw, "summary", "Full page metadata");
    boundedText(raw, "pre", result);
}

function parameterRows(schema, root = schema, prefix = "", depth = 0) {
    if (!schema || depth > 12) return [];
    const dereference = value => value.$ref?.startsWith("#/") ? value.$ref.slice(2).split("/").reduce((object, key) => object?.[key], root) ?? value : value;
    schema = dereference(schema);
    const rows = [];
    for (const [name, raw] of Object.entries(schema.properties ?? {})) {
        const value = dereference(raw);
        const alternatives = value.anyOf ?? value.oneOf ?? [];
        const path = prefix + name;
        const types = value.type ?? alternatives.map(option => dereference(option).type ?? "object").join(" | ");
        const allowed = value.enum ?? alternatives.flatMap(option => dereference(option).enum ?? (option.const === undefined ? [] : [option.const]));
        rows.push([path, Array.isArray(types) ? types.join(" | ") : types || "object", (schema.required ?? []).includes(name) ? "Yes" : "No",
            raw.default === undefined && value.default === undefined ? "—" : JSON.stringify(raw.default === undefined ? value.default : raw.default), allowed.length ? JSON.stringify(allowed) : "—"]);
        for (const child of [value, ...alternatives]) {
            rows.push(...parameterRows(child, root, path + ".", depth + 1));
            const items = dereference(child).items;
            if (items) rows.push(...parameterRows(items, root, path + "[].", depth + 1));
        }
    }
    return rows;
}

function renderTools(parent, tools, resources, open) {
    const toolRows = tools.tools ?? [];
    listNotice(parent, toolRows, tools.nextCursor);
    for (const tool of toolRows.slice(0, browseLimit)) {
        const article = text(parent, "article", "");
        text(article, "h3", tool.name);
        boundedText(article, "p", tool.description ?? "");
        const table = text(article, "table", "");
        const head = text(table, "tr", "");
        for (const label of ["Name", "Type", "Required", "Default", "Allowed values"]) text(head, "th", label);
        const rows = parameterRows(tool.inputSchema);
        for (const row of rows.slice(0, browseLimit)) {
            const tr = text(table, "tr", "");
            for (const cell of row) boundedText(tr, "td", cell);
        }
        if (rows.length > browseLimit) text(article, "p", "Parameter list truncated.");
        const raw = text(article, "details", "");
        text(raw, "summary", "Raw schema");
        boundedText(raw, "pre", tool.inputSchema);
    }
    text(parent, "h3", "Resources");
    const resourceRows = resources.resources ?? [];
    listNotice(parent, resourceRows, resources.nextCursor);
    for (const resource of resourceRows.slice(0, browseLimit)) {
        const article = text(parent, "article", "");
        text(article, "button", resource.name ?? resource.uri).addEventListener("click", () => open(resource.uri));
        text(article, "p", resource.uri);
        boundedText(article, "p", resource.description ?? "");
    }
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
    async function mcp(method, params = {}) {
        const version = "2026-07-28";
        const headers = {"Content-Type": "application/json", Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": version, "Mcp-Method": method};
        if (method === "tools/call") headers["Mcp-Name"] = params.name;
        if (method === "resources/read") headers["Mcp-Name"] = params.uri;
        const result = await request("/mcp", {method: "POST", headers,
            body: JSON.stringify({jsonrpc: "2.0", id: ++sequence, method, params: {...params,
                _meta: {"io.modelcontextprotocol/protocolVersion": version,
                    "io.modelcontextprotocol/clientInfo": {name: "operator-ui", version: "1.0"},
                    "io.modelcontextprotocol/clientCapabilities": {}}}})});
        if (result.error || result.result?.isError) throw new Error(result.error?.message || result.result.content?.[0]?.text || "Tool failed");
        return result.result;
    }
    async function tool(name, args) {
        return JSON.parse((await mcp("tools/call", {name, arguments: args})).content[0].text);
    }
    function admin(mode, args = {}) { return tool("context_admin", {mode, ...args}); }
    let browseView = "cache", browseSequence = 0;
    async function browse() {
        const generation = ++browseSequence;
        const options = byId("browse-options"), list = byId("browse-list"), detail = byId("browse-detail");
        options.replaceChildren(); list.replaceChildren(); detail.replaceChildren();
        byId("browse-project").textContent = selected ? "Selected project: " + byId("project").selectedOptions[0]?.textContent : "Select a project in Projects.";
        if (!selected && browseView !== "tools") return;
        const args = selected ? selector() : {};
        const current = () => generation === browseSequence && view === "browse";
        const pending = new WeakMap();
        const load = async (parent, operation, render) => {
            const ticket = {};
            pending.set(parent, ticket);
            const active = () => current() && pending.get(parent) === ticket;
            parent.textContent = "Loading…";
            try {
                const result = await operation();
                if (active()) { parent.replaceChildren(); render(parent, result); }
            } catch (error) { if (active()) parent.textContent = "Error: " + error.message; }
        };
        const select = (label, values) => {
            const wrapper = text(options, "label", label);
            const control = text(wrapper, "select", "");
            for (const [value, name] of values) text(control, "option", name).value = value;
            control.value = values[0][0];
            return control;
        };
        if (browseView === "cache") {
            const source = select("Cache", [["stored", "Stored entries"], ["memory", "In-memory entries"]]);
            const sort = select("Sort", [["age", "Newest first"], ["size", "Largest first"]]);
            const prefix = text(text(options, "label", "Type/key prefix"), "input", "");
            const filter = text(text(options, "label", "Filter displayed entries"), "input", "");
            let payload;
            const render = () => {
                list.replaceChildren();
                renderCache(list, payload, row => load(detail, () => admin("state_browser", {...args, state_source: source.value, state_key: row.key}), renderEntry), filter.value, sort.value);
            };
            const reload = () => load(list, () => admin("state_browser", {...args, state_source: source.value, state_prefix: prefix.value, max_entries: browseLimit}), (_, result) => { payload = result; render(); });
            const reloadSource = () => { pending.delete(detail); detail.replaceChildren(); payload = undefined; return reload(); };
            source.addEventListener("change", reloadSource);
            text(options, "button", "Load entries").addEventListener("click", reloadSource);
            sort.addEventListener("change", () => { if (payload) render(); });
            filter.addEventListener("input", () => { if (payload) render(); });
            await reload();
        } else if (browseView === "wiki") {
            const scope = select("Scope", [["selected_project", "This project"], ["all_authorized", "All projects"]]);
            const query = text(text(options, "label", "Search wiki"), "input", "");
            const status = text(options, "div", "Loading wiki status…");
            const resolve = reference => load(detail, () => tool("result_reference_resolve", {reference, project_id: reference.project_id}), (parent, result) => renderWikiPage(parent, result, resolve));
            const search = () => { pending.delete(detail); detail.replaceChildren(); return load(list, () => tool("context_lookup", {...args, mode: "wiki_search", wiki_scope: scope.value, query: query.value, max_results: browseLimit}), (parent, result) => renderWiki(parent, result, row => {
                if (row.reference?.kind === "wiki_source") return resolve(row.reference);
                return load(detail, () => tool("context_lookup", {mode: "wiki_get", path: row.page_id, project_id: row.project_id}), (parent, page) => renderWikiPage(parent, page, resolve));
            })); };
            text(options, "button", "Search").addEventListener("click", search);
            scope.addEventListener("change", search);
            await Promise.all([search(), load(status, () => admin("wiki", {...args, action: "status"}), (parent, result) => fields(parent, [["Generation", result.generation], ["Chunks", result.chunk_count], ["Refresh", result.source_refresh?.status]]))]);
        } else {
            await load(list, () => Promise.all([mcp("tools/list"), mcp("resources/list")]), (parent, [tools, resources]) => renderTools(parent, tools, resources, uri => load(detail, () => mcp("resources/read", {uri}), (parent, result) => boundedText(parent, "pre", result))));
        }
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
            const priorSelection = selected;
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
            if (view === "browse" && priorSelection !== selected) browse();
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
        if (view === "browse") browse();
        refresh();
    });
    for (const button of document.querySelectorAll("[data-view]")) button.addEventListener("click", () => {
        view = button.dataset.view;
        for (const nav of document.querySelectorAll("[data-view]")) {
            byId(nav.dataset.view).hidden = nav !== button;
            if (nav === button) nav.setAttribute("aria-current", "page");
            else nav.removeAttribute("aria-current");
        }
        if (view === "browse") return browse();
        browseSequence++;
        return refresh();
    });
    for (const button of document.querySelectorAll("[data-browse]")) button.addEventListener("click", () => { browseView = button.dataset.browse; return browse(); });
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
if (typeof module !== "undefined") module.exports = {text, findings, projectDetails, setup, start, renderCache, renderEntry, renderWiki, renderWikiPage, renderTools, parameterRows};
if (typeof document !== "undefined") start(document);
