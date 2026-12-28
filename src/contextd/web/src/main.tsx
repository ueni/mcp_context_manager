import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Button,
  Dialog,
  Heading,
  Modal,
  ModalOverlay,
  ListBox,
  ListBoxItem,
  Menu,
  MenuItem,
  MenuTrigger,
  Popover,
} from "react-aria-components";
import "./style.css";
import {
  Api,
  AuthenticationRequired,
  Discovery,
  projectDetails,
  selector,
  type Payload,
  type Project,
} from "./api";
import { measurement, number, pruneResult, size, watcherState } from "./format";
import { UpdateNotice } from "./UpdateNotice";
import { SetupPage } from "./SetupPage";
import { Browser } from "./Browser";
import { LicencesPage } from "./LicencesPage";

const pages = {
  overview: "Overview",
  tools: "Tools",
  setup: "Setup",
  licences: "Licences",
  project: "Status",
  cache: "Cache",
  wiki: "Wiki",
} as const;
type Page = keyof typeof pages;
const projectPages = ["project", "cache", "wiki"];
function route() {
  const [path, query] = location.hash.slice(1).split("?", 2);
  const [page, id, entry] = path.split("/");
  const params = new URLSearchParams(query);
  const decode = (value: string | undefined) => {
    try {
      return decodeURIComponent(value || "");
    } catch {
      return "";
    }
  };
  return {
    page: Object.hasOwn(pages, page) ? (page as Page) : ("overview" as Page),
    id: decode(id) || "default",
    entry: decode(entry),
    browseMode:
      page === "cache"
        ? params.get("source")
        : page === "wiki"
          ? params.get("scope")
          : null,
  };
}
function href(page: Page, id = "default", entry = "", browseMode?: string) {
  const query =
    browseMode && (page === "cache" || page === "wiki")
      ? `?${page === "cache" ? "source" : "scope"}=${encodeURIComponent(browseMode)}`
      : "";
  return `#${page}/${encodeURIComponent(id)}${entry ? "/" + encodeURIComponent(entry) : ""}${query}`;
}
export function Technical({ value }: { value: unknown }) {
  return (
    <details>
      <summary>Technical details</summary>
      <pre>{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}
export function Facts({ facts }: { facts: [string, unknown][] }) {
  return (
    <dl className="facts">
      {facts.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value == null ? "–" : String(value)}</dd>
        </div>
      ))}
    </dl>
  );
}
const actions = [
  { label: "Load project", mode: "warmup", success: "Project is ready." },
  { label: "Warm up", mode: "warmup", success: "Project warmed up." },
  {
    label: "Refresh index",
    mode: "index_refresh",
    success: "Index refreshed.",
  },
  {
    label: "Refresh wiki",
    mode: "wiki",
    action: "refresh",
    success: "Wiki refresh requested.",
  },
  { label: "Remove expired entries", mode: "cache_prune", success: "" },
  {
    label: "Turn on usage statistics",
    mode: "monitor_usage",
    action: "enable",
    success: "Usage statistics are on.",
  },
  {
    label: "Turn off usage statistics",
    mode: "monitor_usage",
    action: "disable",
    success: "Usage statistics are off.",
  },
];
type Action = (typeof actions)[number];
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
function Theme() {
  const [choice, setChoice] = useState(() => {
    try {
      return localStorage.getItem("theme") || "system";
    } catch {
      return "system";
    }
  });
  return (
    <label>
      Theme
      <select
        className="in"
        value={choice}
        onChange={(e) => {
          let next = e.target.value;
          try {
            localStorage.setItem("theme", next);
          } catch {
            next = "system";
          }
          setChoice(next);
          window.dispatchEvent(new CustomEvent("themechange", { detail: next }));
        }}
      >
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  );
}
export function App() {
  const client = useQueryClient();
  const [token, setToken] = useState("");
  const api = useMemo(() => new Api(token), [token]);
  const discovery = useMemo(() => new Discovery(api), [api]);
  const [current, setCurrent] = useState(route);
  const { page, id, entry, browseMode } = current;
  const [paused, setPaused] = useState(false);
  const [hidden, setHidden] = useState(document.hidden);
  const [online, setOnline] = useState(navigator.onLine);
  const [signin, setSignin] = useState(false);
  const [draft, setDraft] = useState("");
  const [rejected, setRejected] = useState(false);
  const [palette, setPalette] = useState(false);
  const [search, setSearch] = useState("");
  const [confirm, setConfirm] = useState<Action>();
  const [running, setRunning] = useState<{ label: string; project?: string }>();
  const [message, setMessage] = useState<{ text: string; project?: string }>();
  const [rescanning, setRescanning] = useState(false);
  const [mobile, setMobile] = useState(false);
  const heading = useRef<HTMLElement>(null);
  const lastRoute = useRef(`${page}/${id}`);
  const polling = !paused && !hidden && !signin ? 5000 : false;
  useEffect(() => {
    const change = () => {
      setCurrent(route());
      setMobile(false);
    };
    const visibility = () => setHidden(document.hidden);
    const connection = () => setOnline(navigator.onLine);
    const keyboard = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearch("");
        setPalette(true);
      }
    };
    window.addEventListener("hashchange", change);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("keydown", keyboard);
    window.addEventListener("online", connection);
    window.addEventListener("offline", connection);
    return () => {
      window.removeEventListener("hashchange", change);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("keydown", keyboard);
      window.removeEventListener("online", connection);
      window.removeEventListener("offline", connection);
    };
  }, []);
  useEffect(() => {
    if (lastRoute.current !== `${page}/${id}`) {
      heading.current?.focus();
      lastRoute.current = `${page}/${id}`;
    }
  }, [page, id]);
  const diagnostics = useQuery({
    queryKey: ["diagnostics", token],
    queryFn: async () => {
      const [health, config] = await Promise.all([
        api.request("/healthz"),
        api.request("/v1/diagnostics"),
      ]);
      return { health, config };
    },
    enabled: !signin,
    refetchInterval: polling,
    refetchOnWindowFocus: Boolean(polling),
    refetchOnReconnect: Boolean(polling),
    retry: false,
  });
  const catalog = useQuery({
    queryKey: ["catalog", token],
    queryFn: () => discovery.load(page === "overview"),
    enabled: !signin,
    refetchInterval: polling,
    refetchOnWindowFocus: Boolean(polling),
    refetchOnReconnect: Boolean(polling),
    retry: false,
  });
  const active = useQuery({
    queryKey: ["active", token],
    queryFn: () => api.admin("active_projects", { max_entries: 1000 }),
    enabled: !signin,
    refetchInterval: polling,
    refetchOnWindowFocus: Boolean(polling),
    refetchOnReconnect: Boolean(polling),
    retry: false,
  });
  const usage = useQuery({
    queryKey: ["usage", token],
    queryFn: () => api.admin("monitor_usage", { action: "status" }),
    enabled: !signin,
    refetchInterval: polling,
    refetchOnWindowFocus: Boolean(polling),
    refetchOnReconnect: Boolean(polling),
    retry: false,
  });
  const isDefault = (project: Project) =>
    project.source === "repo_path" || project.state?.state_key === "rust-v2";
  const activeProjects = (active.data?.projects ?? []) as Project[];
  const loaded = activeProjects.some((p) =>
    id === "default" ? isDefault(p) : p.project_id === id,
  );
  const details = useQuery({
    queryKey: ["project", token, id],
    queryFn: () => projectDetails(api, id),
    enabled: !signin && page === "project" && loaded,
    refetchInterval: polling,
    refetchOnWindowFocus: Boolean(polling),
    refetchOnReconnect: Boolean(polling),
    retry: false,
  });
  useEffect(() => {
    if (
      [
        diagnostics.error,
        catalog.error,
        active.error,
        usage.error,
        details.error,
      ].some((e) => e instanceof AuthenticationRequired)
    ) {
      setRejected(Boolean(token));
      setSignin(true);
    }
  }, [
    token,
    diagnostics.error,
    catalog.error,
    active.error,
    usage.error,
    details.error,
  ]);
  const catalogProjects: Project[] = catalog.data?.projects ?? [];
  const defaultProject = [...catalogProjects, ...activeProjects].find(isDefault);
  const namedProjects = [
    ...catalogProjects,
    ...activeProjects.filter(
      (p) => !catalogProjects.some((known) => known.project_id === p.project_id),
    ),
  ].map((p, _, all) => {
    const peers = all.filter(
      (other) => other.project_id !== p.project_id && other.name === p.name,
    );
    if (!peers.length) return p;
    let length = 8;
    while (
      peers.some((other) => other.project_id.slice(-length) === p.project_id.slice(-length))
    )
      length++;
    return { ...p, name: `${p.name} (${p.project_id.slice(-length)})` };
  });
  const defaultName =
    namedProjects.find((p) => p.project_id === defaultProject?.project_id)
      ?.name ?? "Configured default repository";
  const projects: Project[] = [
    { project_id: "default", name: defaultName },
    ...namedProjects.filter(
      (p) =>
        p.project_id !== defaultProject?.project_id &&
        catalogProjects.some((known) => known.project_id === p.project_id),
    ),
  ];
  const project = (id === "default" ? projects : namedProjects).find(
    (p) => p.project_id === id,
  );
  const old =
    !online ||
    active.isError ||
    [diagnostics, catalog, active, usage, details].some(
      (q) =>
        q.isError &&
        (q.data !== undefined || q === diagnostics || q === catalog),
    );
  const navigate = (next: Page, projectId = id) => {
    location.hash = href(next, projectId);
    setCurrent(route());
    setMobile(false);
    setMessage(undefined);
  };
  async function run(action: Action) {
    setConfirm(undefined);
    const target = action.mode === "monitor_usage" ? undefined : id;
    setRunning({ label: action.label, project: target });
    setMessage(undefined);
    try {
      const args = action.mode === "monitor_usage" ? {} : selector(id);
      const result = await api.admin(action.mode, {
        ...args,
        ...(action.action ? { action: action.action } : {}),
      });
      setMessage({
        text:
          action.mode === "cache_prune" ? pruneResult(result) : action.success,
        project: target,
      });
      await Promise.all([
        client.invalidateQueries({ queryKey: ["active"] }),
        client.invalidateQueries({ queryKey: ["project"] }),
        client.invalidateQueries({ queryKey: ["usage"] }),
      ]);
    } catch (error) {
      if (error instanceof AuthenticationRequired) {
        setRejected(Boolean(token));
        setSignin(true);
      }
      setMessage({
        text: `${action.label} failed: ${errorText(error)}.`,
        project: target,
      });
    } finally {
      setRunning(undefined);
    }
  }
  function invoke(action: Action) {
    if (running) return;
    if (action.action === "enable") setConfirm(action);
    else void run(action);
  }
  const button = (action: Action) => (
    <button
      key={action.label}
      className="btn"
      disabled={Boolean(running)}
      onClick={() => invoke(action)}
    >
      {running?.label === action.label &&
      (!running.project || running.project === id)
        ? `${action.label}…`
        : action.label}
    </button>
  );
  const paletteItems = [
    ...Object.entries(pages).map(([key, label]) => ({
      label,
      kind: "Page",
      run: () => navigate(key as Page),
    })),
    ...projects.map((p) => ({
      label: p.name,
      kind: "Project",
      run: () => navigate("project", p.project_id),
    })),
    ...actions
      .filter((a) =>
        a.mode === "monitor_usage"
          ? Boolean(usage.data) &&
            (a.action === "enable") !== Boolean(usage.data?.enabled)
          : Boolean(active.data) &&
            (loaded ? a.label !== "Load project" : a.label === "Load project"),
      )
      .map((a) => ({ label: a.label, kind: "Action", run: () => invoke(a) })),
  ].filter((item) => item.label.toLowerCase().includes(search.toLowerCase()));
  if (signin)
    return (
      <main className="signin panel form">
        <h1>Sign in</h1>
        <p>Enter the server bearer token to connect.</p>
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            client.clear();
            setToken(draft);
            setDraft("");
            setSignin(false);
          }}
        >
          <label>
            Bearer token
            <input
              className="in"
              type="password"
              autoComplete="off"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              required
              autoFocus
              aria-invalid={rejected || undefined}
              aria-describedby={rejected ? "token-error" : undefined}
            />
          </label>
          {rejected && (
            <p id="token-error" role="alert">This token was not accepted</p>
          )}
          <button className="btn pri">Connect</button>
        </form>
      </main>
    );
  const config = diagnostics.data?.config;
  const findings = config
    ? [
        ...(diagnostics.data?.health.status !== "ok"
          ? ["The server health check needs attention."]
          : []),
        ...(!config.bind_loopback && !config.authentication
          ? ["The server is reachable from the network without authentication."]
          : []),
        ...(config.missing_roots
          ? [`${config.missing_roots} allowed folders are missing.`]
          : []),
        ...(!config.default_repository_present
          ? ["The default repository is missing."]
          : []),
      ]
    : [];
  const activeIds = new Set(
    (active.data?.projects ?? []).map((p: Project) => p.project_id),
  );
  const report = details.data?.report,
    metrics = report?.metrics,
    freshness = metrics?.index_freshness;
  const watcherFailed = freshness?.watcher?.status === "failed";
  const activeError = active.isError && (
    <div className="note" role="alert">
      <p>Active projects unavailable: {errorText(active.error)}.</p>
      <button
        className="btn"
        disabled={active.isFetching}
        onClick={() => void active.refetch()}
      >
        Retry project status
      </button>
    </div>
  );
  const navigation = (
    <>
      <div className="brand">[·] Context Manager</div>
      <nav aria-label="Server">
        <h3>Server</h3>
        {(["overview", "tools", "setup", "licences"] as Page[]).map((p) => (
          <a
            key={p}
            href={href(p, id)}
            onClick={() => setMobile(false)}
            aria-current={page === p ? "page" : undefined}
          >
            {pages[p]}
          </a>
        ))}
      </nav>
      <MenuTrigger>
        <Button
          className="switch"
          aria-label={`Switch project, ${project?.name ?? id}`}
        >
          <span>
            <small>Project</small>
            <b>{project?.name ?? id}</b>
          </span>
          <span aria-hidden="true">⌄</span>
        </Button>
        <Popover className="project-menu">
          <Menu
            aria-label="Projects"
            onAction={(key) =>
              navigate(
                projectPages.includes(page) ? page : "project",
                String(key),
              )
            }
          >
            {projects.map((p) => (
              <MenuItem className="row" id={p.project_id} key={p.project_id}>
                {p.name}
              </MenuItem>
            ))}
          </Menu>
        </Popover>
      </MenuTrigger>
      <nav aria-label="Project">
        {(["project", "cache", "wiki"] as Page[]).map((p) => (
          <a
            key={p}
            href={href(p, id)}
            onClick={() => setMobile(false)}
            aria-current={page === p ? "page" : undefined}
          >
            {pages[p]}
          </a>
        ))}
      </nav>
      <div className="foot">
        <span className="mute">{config?.version}</span>
        <Theme />
      </div>
    </>
  );
  return (
    <div className="app min-h-screen bg-background text-foreground">
      <aside>{!mobile && navigation}</aside>
      <main ref={heading} tabIndex={-1}>
        <div className="top">
          <button
            className="btn menu"
            onClick={() => setMobile(true)}
            aria-haspopup="dialog"
            aria-expanded={mobile}
          >
            Menu
          </button>
          <button
            className="find"
            onClick={() => {
              setSearch("");
              setPalette(true);
            }}
          >
            Go to or run… <kbd>Ctrl K</kbd>
          </button>
          <button
            className="live"
            onClick={() => setPaused(!paused)}
            aria-pressed={paused}
            aria-live="polite"
          >
            <i className={`dot ${old ? "warn" : paused ? "off" : ""}`} />
            {paused
              ? "Updates paused"
              : old
                ? "Connection lost · showing last data"
                : diagnostics.isPending
                  ? "Connecting…"
                  : "Live · pause updates"}
          </button>
        </div>
        <div className="page">
          <UpdateNotice
            api={api}
            status={config?.update}
            serverVersion={config?.version}
            refresh={diagnostics.refetch}
            connectionLost={diagnostics.isError}
          />
          <p role="status">
            {!message?.project || message.project === id ? message?.text : ""}
          </p>
          {page === "overview" && (
            <>
              <header>
                <h1>
                  {old
                    ? "Connection needs attention"
                    : !config
                      ? "Connecting to the server…"
                      : findings.length || watcherFailed
                        ? "The server is running, something needs attention"
                        : "The server is running and everything looks good"}
                </h1>
                <p className="mute">
                  {catalog.data?.total_count ?? catalog.data?.count ?? "—"}{" "}
                  projects · {active.data?.count ?? "—"} loaded
                </p>
              </header>
              {activeError}
              {findings.map((f) => (
                <div key={f} className="note">
                  <p>{f}</p>
                  <a className="btn" href={href("setup", id)}>
                    Open setup
                  </a>
                </div>
              ))}
              {watcherFailed && (
                <div className="note">
                  <p>
                    The last report for {project?.name ?? id} showed that the
                    file watcher failed.
                  </p>
                  <a className="btn" href={href("project", id)}>
                    Open project
                  </a>
                </div>
              )}
              <section className="panel">
                <header>
                  <h2>Projects</h2>
                  <button
                    className="btn"
                    disabled={catalog.isFetching || rescanning}
                    onClick={async () => {
                      setRescanning(true);
                      try {
                        const result = await discovery.load(true, true);
                        client.setQueryData(["catalog", token], result);
                        setMessage({
                          text: `Found ${result.total_count ?? result.count ?? 0} projects.`,
                        });
                      } catch (e) {
                        if (e instanceof AuthenticationRequired) {
                          setRejected(Boolean(token));
                          setSignin(true);
                        }
                        setMessage({ text: `Rescan failed: ${errorText(e)}.` });
                      } finally {
                        setRescanning(false);
                      }
                    }}
                  >
                    {rescanning ? "Rescanning…" : "Rescan folder"}
                  </button>
                </header>
                <table>
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>State</th>
                    </tr>
                  </thead>
                  <tbody>
                    {projects.map((p) => (
                      <tr key={p.project_id}>
                        <td>
                          <a href={href("project", p.project_id)}>{p.name}</a>
                        </td>
                        <td>
                          {!active.data
                            ? active.isError
                              ? "Unavailable"
                              : "Checking…"
                            : p.project_id === "default"
                              ? activeProjects.some(isDefault)
                                ? "Loaded"
                                : "Not loaded"
                              : activeIds.has(p.project_id)
                                ? "Loaded"
                                : "Not loaded"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
              <section className="panel">
                <header>
                  <div>
                    <h2>Usage statistics</h2>
                    <p>
                      {usage.data
                        ? usage.data.enabled
                          ? "On."
                          : "Off."
                        : "Unavailable"}
                    </p>
                  </div>
                  {usage.data && button(actions[usage.data.enabled ? 6 : 5])}
                </header>
              </section>
              <Technical value={diagnostics.data} />
            </>
          )}
          {page === "project" && (
            <>
              <div className="head">
                <header>
                  <h1>{project?.name ?? id}</h1>
                  <p className="mute">
                    {details.isError
                      ? "Project data failed to load."
                      : !active.data
                        ? active.isError
                          ? "Project status unavailable"
                          : "Checking project…"
                        : !loaded
                          ? "Not loaded"
                          : freshness?.watcher?.status === "failed"
                            ? "File watcher failed"
                            : freshness?.dirty
                              ? "Index needs refresh"
                              : details.data
                                ? freshness?.dirty === false &&
                                  freshness?.watcher?.status === "healthy"
                                  ? "Up to date"
                                  : watcherState(freshness?.watcher?.status)
                                : "Loading project…"}
                  </p>
                </header>
                <div className="acts">
                  {active.data &&
                    (loaded
                      ? actions.slice(1, 5).map(button)
                      : button(actions[0]))}
                </div>
              </div>
              {activeError}
              {details.isError && (
                <p role="alert">{errorText(details.error)}</p>
              )}
              {!loaded && active.data && (
                <section className="panel form">
                  <h2>This project is not loaded yet</h2>
                  <p>Loading reads the files and builds the search index.</p>
                </section>
              )}
              {loaded && details.data && (
                <>
                  <Facts
                    facts={[
                      ["Files", number(details.data.index.file_count)],
                      ["Symbols", number(details.data.index.symbol_count)],
                      [
                        "Text sections",
                        number(details.data.index.import_count),
                      ],
                      ["Requests", number(metrics?.requests?.total)],
                      [
                        "Tokens saved",
                        number(metrics?.tokens?.context_pack?.saved_tokens_est),
                      ],
                    ]}
                  />
                  <section
                    className="panel form"
                    aria-label="Index and requests"
                  >
                    <p>
                      {watcherState(freshness?.watcher?.status)} ·{" "}
                      {freshness?.dirty === true
                        ? "Changes pending"
                        : freshness?.dirty === false
                          ? "No pending changes"
                          : "Freshness unavailable"}
                    </p>
                    <Facts
                      facts={[
                        [
                          "Context packs",
                          number(
                            metrics?.requests?.by_operation?.context_pack
                              ?.count,
                          ),
                        ],
                        [
                          "Lookup cache hits",
                          number(metrics?.cache?.lookup?.hits),
                        ],
                        ["File cache hits", number(metrics?.cache?.file?.hits)],
                        [
                          "Continuation reuses",
                          number(metrics?.continuation?.reuses),
                        ],
                      ]}
                    />
                  </section>
                  <div className="two">
                    <section className="panel">
                      <header>
                        <h2>Quality checks</h2>
                      </header>
                      <table>
                        <tbody>
                          {(report?.matrix?.checks ?? []).map(
                            (check: Payload) => {
                              const m = measurement(check);
                              return (
                                <tr key={check.key}>
                                  <td>{m.label}</td>
                                  <td>{m.value}</td>
                                  <td>
                                    <span
                                      className={`tag ${check.status === "pass" ? "ok" : check.status === "fail" ? "warn" : ""}`}
                                    >
                                      {m.state}
                                    </span>
                                  </td>
                                </tr>
                              );
                            },
                          )}
                        </tbody>
                      </table>
                    </section>
                    <section className="panel">
                      <header>
                        <h2>Caches</h2>
                        <a href={href("cache", id)}>Browse contents</a>
                      </header>
                      <div className="form">
                        {Object.entries(
                          details.data.cache.namespaces ?? {},
                        ).map(([name, value]) => {
                          const s = value as Payload;
                          return (
                            <p key={name}>
                              {(
                                {
                                  file: "Files",
                                  lookup: "Lookups",
                                  symbols: "Symbols",
                                } as Payload
                              )[name] ?? name}{" "}
                              · {number(s.entries)} entries
                              {typeof s.bytes === "number" && ` · ${size(s.bytes)}`}
                            </p>
                          );
                        })}
                      </div>
                    </section>
                  </div>
                  <Technical value={details.data} />
                </>
              )}
            </>
          )}
          {page === "licences" && <LicencesPage />}
          {page === "setup" && (
            <SetupPage
              entry={entry}
              onEntry={(entryId) => {
                location.hash = href(page, id, entryId);
                setCurrent(route());
              }}
            />
          )}
          {(["cache", "wiki", "tools"] as Page[]).includes(page) && (
            <Browser
              key={`${page}/${id}`}
              page={page as "cache" | "wiki" | "tools"}
              api={api}
              polling={polling}
              id={id}
              entry={entry}
              browseMode={browseMode}
              onEntry={(entryId, mode) => {
                location.hash = href(page, id, entryId, mode);
                setCurrent(route());
              }}
              projects={namedProjects}
              onAuth={() => {
                setRejected(Boolean(token));
                setSignin(true);
              }}
            />
          )}
        </div>
      </main>
      {mobile && (
        <ModalOverlay
          isOpen
          onOpenChange={setMobile}
          isDismissable
          className="overlay navigation-overlay"
        >
          <Modal className="modal mobile-navigation">
            <Dialog aria-label="Navigation">
              <Button
                className="btn"
                autoFocus
                onPress={() => setMobile(false)}
              >
                Close menu
              </Button>
              {navigation}
            </Dialog>
          </Modal>
        </ModalOverlay>
      )}
      {palette && (
        <ModalOverlay
          isOpen
          onOpenChange={setPalette}
          isDismissable
          className="overlay"
        >
          <Modal className="modal">
            <Dialog aria-label="Command palette">
              <Heading slot="title">Go to or run</Heading>
              <input
                autoFocus
                className="in"
                aria-label="Search pages, projects and actions"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && paletteItems.length) {
                    e.preventDefault();
                    setPalette(false);
                    paletteItems[0].run();
                  }
                }}
              />
              <ListBox
                aria-label="Commands"
                selectionMode="none"
                onAction={(key) => {
                  setPalette(false);
                  paletteItems[Number(key)]?.run();
                }}
              >
                {paletteItems.map((item, i) => (
                  <ListBoxItem
                    className="row"
                    id={String(i)}
                    key={i}
                    textValue={item.label}
                  >
                    <b>{item.label}</b>
                    <small>{item.kind}</small>
                  </ListBoxItem>
                ))}
              </ListBox>
              <Button className="btn" onPress={() => setPalette(false)}>
                Close
              </Button>
            </Dialog>
          </Modal>
        </ModalOverlay>
      )}
      {confirm && (
        <ModalOverlay
          isOpen
          onOpenChange={(open) => {
            if (!open) setConfirm(undefined);
          }}
          isDismissable
          className="overlay"
        >
          <Modal className="modal">
            <Dialog>
              <Heading slot="title">Turn on usage statistics?</Heading>
              <p>
                Requests are counted per client and kept for 30 days. Contents
                are not stored.
              </p>
              <div className="acts">
                <Button className="btn" onPress={() => setConfirm(undefined)}>
                  Cancel
                </Button>
                <Button className="btn pri" onPress={() => void run(confirm)}>
                  Turn on
                </Button>
              </div>
            </Dialog>
          </Modal>
        </ModalOverlay>
      )}
    </div>
  );
}
export function Root() {
  const [client] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<Root />);
