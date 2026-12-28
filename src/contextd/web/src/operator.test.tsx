import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./main";
import { Api, Discovery, expired, projectDetails } from "./api";
import {
  duration,
  measurement,
  number,
  pruneResult,
  size,
  watcherState,
} from "./format";
import { setup } from "./setup";
import { readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import axe from "axe-core";
import userEvent from "@testing-library/user-event";

const hostile = "<img src=x onerror=alert(1)>";
const projects = [
  { project_id: "a", name: hostile },
  { project_id: "b", name: "Beta" },
  { project_id: "c", name: "Cold project" },
];
let calls: Record<string, any>[];
let handler: (args: Record<string, any>) => any;
let authenticated: boolean;
let unauthorized: boolean;
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
function mock(args: Record<string, any>) {
  if (args.mode === "projects" || args.mode === "cached_projects")
    return { projects, count: 3 };
  if (args.mode === "active_projects")
    return { projects: projects.slice(0, 2), count: 2 };
  if (args.mode === "index_status")
    return { file_count: args.project_id === "b" ? 20 : 10, symbol_count: 3 };
  if (args.mode === "cache_stats")
    return { namespaces: { file: { entries: 1, bytes: 2303402 } } };
  if (args.mode === "measurement_report")
    return {
      metrics: {
        requests: { total: 1 },
        index_freshness: { dirty: false, watcher: { status: "healthy" } },
      },
      matrix: { checks: [] },
    };
  if (args.mode === "monitor_usage")
    return { enabled: args.action === "enable" };
  if (args.mode === "state_browser")
    return args.state_key
      ? {
          found: true,
          expired: false,
          value: { expires_at: "2000-01-01", text: hostile },
        }
      : { rows: [{ key: hostile, type: "lookup", size_chars: 10 }] };
  if (args.mode === "wiki_search")
    return { results: [{ page_id: "x", project_id: "a", title: hostile }] };
  if (args.mode === "wiki_get")
    return {
      page: {
        title: hostile,
        summary: hostile,
        prompt_injection_signals: { detected: true },
      },
    };
  if (args.mode === "cache_prune") return { lookup_removed: 3 };
  return {};
}
function mount(
  hash = "#overview/default",
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  history.replaceState(null, "", hash);
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  vi.stubGlobal("CSS", {
    escape: (value: string) =>
      value.replace(/[^a-zA-Z0-9_-]/g, (character) => "\\" + character),
  });

  document.title = "Context Manager";
  document.documentElement.lang = "en";
  calls = [];
  handler = mock;
  authenticated = false;
  unauthorized = false;
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, options: RequestInit = {}) => {
      const headers = new Headers(options.headers);
      if (headers.get("Authorization") === "Bearer secret")
        authenticated = true;
      if (unauthorized && !authenticated) return reply({}, 401);
      if (path === "/ui/THIRD-PARTY.json") return reply({}, 404);
      if (path === "/healthz") return reply({ status: "ok" });
      if (path === "/v1/diagnostics")
        return reply({
          version: "1",
          bind_loopback: true,
          default_repository_present: true,
        });
      const body = JSON.parse(String(options.body));
      if (body.method === "tools/list")
        return reply({
          result: {
            tools: [
              {
                name: hostile,
                description: hostile,
                inputSchema: { properties: {} },
              },
            ],
          },
        });
      if (body.method === "resources/list")
        return reply({ result: { resources: [] } });
      const args = body.params.arguments;
      calls.push(args);
      try {
        const value = await handler(args);
        return reply({
          result: { content: [{ text: JSON.stringify(value) }] },
        });
      } catch (e) {
        return reply({ error: { message: (e as Error).message } });
      }
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});
it("signs in only after a 401 and uses the in-memory token", async () => {
  unauthorized = true;
  mount();
  await screen.findByRole("heading", { name: "Sign in" });
  fireEvent.change(screen.getByLabelText("Bearer token"), {
    target: { value: "secret" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await screen.findByText("The server is running and everything looks good");
  expect(authenticated).toBe(true);
  expect(localStorage.length).toBe(0);
});
it("switches projects immediately while previous load runs", async () => {
  let finish: (v: unknown) => void = () => {};
  handler = (args) =>
    args.mode === "index_status" && args.project_id === "a"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : mock(args);
  mount("#project/a");
  await waitFor(() =>
    expect(
      calls.some((c) => c.mode === "index_status" && c.project_id === "a"),
    ).toBe(true),
  );
  await userEvent.click(screen.getByRole("button", { name: /Switch project/ }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Beta" }));
  await screen.findByRole("heading", { name: "Beta" });
  await screen.findByText("20");
  finish({ file_count: 10 });
  await waitFor(() => expect(screen.queryByText("10")).toBeNull());
});
it("offers loading for inactive projects", async () => {
  mount("#project/c");
  await screen.findByText("This project is not loaded yet");
  expect(calls.some((c) => c.mode === "index_status")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Load project" }));
  await screen.findByText("Project is ready.");
});
it("shows a failing project", async () => {
  handler = (args) => {
    if (args.mode === "index_status") throw Error("project failed");
    return mock(args);
  };
  mount("#project/a");
  await screen.findByRole("alert");
  expect(screen.getByRole("alert").textContent).toContain("project failed");
});
for (const [label, mode, message] of [
  ["Warm up", "warmup", "Project warmed up."],
  ["Refresh index", "index_refresh", "Index refreshed."],
  ["Refresh wiki", "wiki", "Wiki refresh requested."],
  ["Remove expired entries", "cache_prune", "Removed 3 expired entries."],
]) {
  it(`${label} succeeds and reports one sentence`, async () => {
    mount("#project/a");
    await screen.findByText("Up to date");
    fireEvent.click(screen.getByRole("button", { name: label }));
    await screen.findByText(message);
    expect(calls.some((c) => c.mode === mode)).toBe(true);
  });
  it(`${label} reports failure`, async () => {
    handler = (args) => {
      if (args.mode === mode) throw Error("failed");
      return mock(args);
    };
    mount("#project/a");
    await screen.findByText("Up to date");
    fireEvent.click(screen.getByRole("button", { name: label }));
    await screen.findByText(new RegExp(label + " failed"));
  });
}
it("requires confirmation before enabling usage statistics", async () => {
  mount();
  const button = await screen.findByRole("button", {
    name: "Turn on usage statistics",
  });
  fireEvent.click(button);
  await screen.findByRole("dialog");
  expect(calls.some((c) => c.action === "enable")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(button);
  fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
  await screen.findByText("Usage statistics are on.");
});
it("retains the previous data when a connection fails and restores it", async () => {
  mount();
  await screen.findByText("The server is running and everything looks good");
  const fetcher = vi.mocked(fetch);
  const original = fetcher.getMockImplementation()!;
  fetcher.mockRejectedValue(new Error("offline"));
  await screen.findByText(/Connection lost/, {}, { timeout: 7000 });
  expect(screen.getAllByText(hostile).length).toBeGreaterThan(0);
  fetcher.mockImplementation(original);
  await screen.findByText(
    "The server is running and everything looks good",
    {},
    { timeout: 7000 },
  );
}, 16000);
it("limits full discoveries and opens project before measuring", async () => {
  const api = new Api();
  const discovery = new Discovery(api);
  const clock = vi.spyOn(Date, "now").mockReturnValue(0);
  await discovery.load(true);
  await discovery.load(true);
  clock.mockReturnValue(60000);
  await discovery.load(false);
  await discovery.load(true);
  await discovery.load(true, true);
  clock.mockRestore();
  expect(calls.map((c) => c.mode)).toEqual([
    "projects",
    "cached_projects",
    "cached_projects",
    "projects",
    "projects",
  ]);
  calls = [];
  await projectDetails(api, "a");
  expect(calls.map((c) => c.mode)).toEqual([
    "index_status",
    "cache_stats",
    "measurement_report",
  ]);
});
it("uses server expiry flags over a skewed browser clock", () => {
  expect(
    expired(
      { expired: false, value: { expires_at: "2000-01-01" } },
      Date.parse("2100-01-01"),
    ),
  ).toBe(false);
  expect(
    expired({ expired: true, value: { expires_at: "2100-01-01" } }, 0),
  ).toBe(true);
  expect(
    expired({ value: { expires_at: "2000-01-01" } }, Date.parse("2020-01-01")),
  ).toBe(true);
});
it("shows cache entries and wiki warning as text", async () => {
  mount("#cache/a");
  const entry = await within(
    await screen.findByRole("listbox", { name: "cache entries" }),
  ).findByRole("option", { name: (name) => name.includes(hostile) });
  await userEvent.click(entry);
  await screen.findByText(/"text":/);
  expect(screen.queryByText("Entry expired.")).toBeNull();
  act(() => {
    location.hash = "#wiki/a";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  await userEvent.click(
    await within(
      await screen.findByRole("listbox", { name: "wiki entries" }),
    ).findByRole("option", { name: (name) => name.includes(hostile) }),
  );
  await screen.findByText(/prompt-injection signal/);
  expect(document.querySelector("img")).toBeNull();
});
it("shows hostile tool names as text", async () => {
  mount("#tools/a");
  await userEvent.click(
    await within(
      await screen.findByRole("listbox", { name: "tools entries" }),
    ).findByRole("option", { name: (name) => name.includes(hostile) }),
  );
  await screen.findByRole("heading", { name: hostile });
  expect(document.querySelector("img")).toBeNull();
});
it("formats every measurement label, unit, status, and missing value", () => {
  const checks = [
    [
      "telemetry.context_pack.samples",
      "Context packs measured",
      "requests",
      1234,
      "1,234",
    ],
    [
      "tokens.context_pack.compression_factor_est",
      "Compression",
      "factor",
      2.34,
      "2.3 × smaller",
    ],
    [
      "tokens.context_pack.saved_est",
      "Tokens saved",
      "tokens_est",
      12345,
      "12,345",
    ],
    [
      "quality.required_anchor_recall",
      "Relevant files found",
      "ratio",
      0.875,
      "88%",
    ],
    ["quality.noise_ratio", "Unneeded results", "ratio", 0.5, "50%"],
  ] as const;
  for (const [key, label, unit, current, value] of checks) {
    for (const [status, state] of [
      ["pass", "Good"],
      ["fail", "Needs attention"],
      ["insufficient", "Not enough data"],
      ["unknown", "Unavailable"],
    ]) {
      expect(measurement({ key, unit, current, status })).toEqual({
        label,
        state,
        value,
      });
      for (const missing of [null, undefined])
        expect(measurement({ key, unit, current: missing, status })).toEqual({
          label,
          state,
          value: "–",
        });
    }
  }
  expect(measurement({ key: "new.metric", current: 0 })).toEqual({
    label: "new.metric",
    state: "Unavailable",
    value: "0",
  });
});
it("formats every watcher state and size boundary", () => {
  for (const [state, wording] of [
    ["healthy", "Watching for file changes"],
    ["starting", "File watcher is starting"],
    ["failed", "File watcher failed"],
    ["unloaded", "Not loaded"],
    ["unknown", "File watcher status unavailable"],
    [null, "File watcher status unavailable"],
    [undefined, "File watcher status unavailable"],
  ])
    expect(watcherState(state)).toBe(wording);
  for (const [bytes, wording] of [
    [0, "0 B"],
    [999, "999 B"],
    [1000, "1 KB"],
    [1500, "1.5 KB"],
    [1000000, "1 MB"],
    [2303402, "2.3 MB"],
    [1000000000, "1 GB"],
    [1500000000, "1.5 GB"],
    [null, "–"],
    [undefined, "–"],
  ])
    expect(size(bytes)).toBe(wording);
  expect(number(1234)).toBe("1,234");
  expect(number(null)).toBe("–");
  expect(number(undefined)).toBe("–");
  for (const [ms, wording] of [
    [0, "0 s"],
    [59000, "59 s"],
    [60000, "1 min"],
    [3600000, "1 h"],
    [86400000, "1 d"],
  ] as const)
    expect(duration(ms)).toBe(wording);
  expect(pruneResult({})).toBe("Nothing to remove.");
  expect(pruneResult({ lookup_removed: 1 })).toBe("Removed 1 expired entry.");
  expect(
    pruneResult({
      lookup_removed: 1,
      deferred_removed: 2,
      reference_removed: 3,
    }),
  ).toBe("Removed 6 expired entries.");
});
const fields = {
  root: "/home/user/my repos",
  repository: '/home/user/my repos/a"$%',
  state: '/state/$%"',
  program: '/home/user/.local/bin/my program"$%',
  port: "8000",
  reach: "local",
  host: "server.local",
  publicBase: "https://server.example",
  authorizationServer: "https://auth.example",
};
for (const reach of ["local", "network"])
  it(`generates all ${reach} setup outputs with escaped paths`, () => {
    const result = setup({ ...fields, reach });
    expect(Object.keys(result)).toHaveLength(7);
    const updates = setup({ ...fields, reach, program: "/home/user/my bin/mcp-context-manager" });
    expect(Object.keys(updates)).toHaveLength(8);
    expect(updates["Manual updates"]).toContain("--bin-dir '/home/user/my bin'");
    expect(updates["Manual updates"]).toContain("install");
    expect(updates["Automatic updates"]).toContain("install --auto");
    expect(result["systemd user unit"]).toContain(
      'ExecStart="/home/user/.local/bin/my program\\"$$%%"',
    );
    expect(result["Docker Compose"]).toContain("$$%");
    expect(result["Environment file"]).toContain("\\$%");
    expect(result["Codex"]).toContain("/mcp");
    expect(result["Claude Code"]).toContain("/mcp");
    expect(
      JSON.parse(result["Generic MCP client"]).mcpServers["mcp-context-manager"]
        .url,
    ).toContain("/mcp");
    expect(result["Environment file"].includes("MCP_HTTP_BEARER_TOKEN")).toBe(
      reach === "network",
    );
  });
it("issue 74: only offers update commands for the required program name", () => {
  const result = setup({ ...fields, program: "/opt/context/server" });
  expect(result["systemd user unit"]).toContain('ExecStart="/opt/context/server"');
  expect(result).not.toHaveProperty("Manual updates");
  expect(result).not.toHaveProperty("Automatic updates");
  expect(result.Updates).toBe("Updates require a program named mcp-context-manager.");
  const valid = setup({ ...fields, program: "/opt/context/mcp-context-manager" });
  expect(valid["Manual updates"]).toContain("'/opt/context/mcp_context_update.py' --bin-dir '/opt/context'");
  expect(valid["Automatic updates"]).toBe(valid["Manual updates"] + " --auto");
  expect(valid).not.toHaveProperty("Updates");
});
it("rejects invalid setup paths and ports", () => {
  for (const port of ["0", "65536", "-1", "1.2", "abc"])
    expect(() => setup({ ...fields, port })).toThrow();
  for (const key of ["root", "repository", "program", "state"])
    expect(() => setup({ ...fields, [key]: "relative" })).toThrow();
});
it("persists theme choice and runs axe on both themes", async () => {
  mount();
  await screen.findByText("The server is running and everything looks good");
  for (const theme of ["light", "dark", "system"]) {
    fireEvent.change(screen.getByLabelText("Theme"), {
      target: { value: theme },
    });
    expect(localStorage.getItem("theme")).toBe(theme);
    document.documentElement.dataset.theme = theme;
    const result = await axe.run(document, {
      rules: { "color-contrast": { enabled: true } },
    });
    expect(result.violations.map((v) => v.id)).toEqual([]);
  }
});
it("ships less than 250 KB gzipped of script and styles", () => {
  const files = readdirSync("dist").filter((name) => /\.(js|css)$/.test(name));
  expect(files.length).toBeGreaterThan(0);
  expect(
    files.reduce(
      (sum, name) => sum + gzipSync(readFileSync("dist/" + name)).length,
      0,
    ),
  ).toBeLessThan(250000);
});

it("loads the configured default explicitly when it is unloaded", async () => {
  mount("#project/default");
  await screen.findByText("This project is not loaded yet");
  expect(calls.some((c) => c.mode === "measurement_report")).toBe(false);
  handler = (args) => {
    if (args.mode === "warmup") throw Error("cannot load");
    return mock(args);
  };
  fireEvent.click(screen.getByRole("button", { name: "Load project" }));
  await screen.findByText(/Load project failed/);
});
for (const enabled of [false, true]) {
  it(`usage statistics ${enabled ? "disable" : "enable"} failure stays visible`, async () => {
    handler = (args) => {
      if (args.mode === "monitor_usage") {
        if (args.action === "status") return { enabled };
        throw Error("cannot change");
      }
      return mock(args);
    };
    mount();
    fireEvent.click(
      await screen.findByRole("button", {
        name: enabled
          ? "Turn off usage statistics"
          : "Turn on usage statistics",
      }),
    );
    if (!enabled)
      fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await screen.findByText(/usage statistics failed/);
  });
}
it("turns usage statistics off without confirmation", async () => {
  handler = (args) =>
    args.mode === "monitor_usage"
      ? { enabled: args.action === "status" }
      : mock(args);
  mount();
  fireEvent.click(
    await screen.findByRole("button", { name: "Turn off usage statistics" }),
  );
  await screen.findByText("Usage statistics are off.");
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("applies the saved theme before mounting and follows system changes", () => {
  const listeners: (() => void)[] = [];
  const media = {
    matches: true,
    addEventListener: (_event: string, callback: () => void) =>
      listeners.push(callback),
  };
  vi.stubGlobal("matchMedia", () => media);
  localStorage.setItem("theme", "system");
  // Run the shipped external script in the test window, as the HTML does before mounting.
  window.eval(readFileSync("public/theme.js", "utf8"));
  expect(document.documentElement.dataset.theme).toBe("dark");
  media.matches = false;
  listeners.forEach((l) => l());
  expect(document.documentElement.dataset.theme).toBe("light");
  localStorage.setItem("theme", "dark");
  window.dispatchEvent(new Event("themechange"));
  expect(document.documentElement.dataset.theme).toBe("dark");
  media.matches = true;
  listeners.forEach((l) => l());
  media.matches = false;
  listeners.forEach((l) => l());
  expect(document.documentElement.dataset.theme).toBe("dark");
});
// Compute WCAG contrast using the actual OKLCH theme declarations. JSDOM cannot
// render pixels, so axe's contrast rule is supplemented with these colour checks.
function luminance([L, C, h]: number[]) {
  const a = C * Math.cos((h * Math.PI) / 180),
    b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (n: number) => Math.max(0, Math.min(1, n));
  return (
    0.2126 * clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s) +
    0.7152 * clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s) +
    0.0722 * clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)
  );
}
it("meets text contrast in both colour themes", () => {
  const css = readFileSync("src/style.css", "utf8");
  for (const selector of [":root {", '[data-theme="dark"] {']) {
    const body = css.split(selector)[1].split("}")[0];
    const colors = Object.fromEntries(
      [...body.matchAll(/--([\w-]+): oklch\(([\d. ]+)\)/g)].map(
        ([, name, numbers]) => [
          name,
          luminance(numbers.split(" ").map(Number)),
        ],
      ),
    );
    for (const [text, background] of [
      ["ink", "bg"],
      ["ink", "panel"],
      ["ink", "sunk"],
      ["mute", "bg"],
      ["mute", "panel"],
      ["mute", "sunk"],
      ["accent", "accent-soft"],
      ["accent", "panel"],
      ["on-accent", "accent"],
      ["ok", "ok-soft"],
      ["warn", "warn-soft"],
      ["bad", "bad-soft"],
      ["bad", "panel"],
    ]) {
      const low = Math.min(colors[text], colors[background]);
      const high = Math.max(colors[text], colors[background]);
      expect(
        (high + 0.05) / (low + 0.05),
        `${selector} ${text} on ${background}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  }
});
for (const [page, title] of [
  ["project/a", hostile],
  ["cache/a", "Cache"],
  ["wiki/a", "Wiki"],
  ["tools/a", "Tools"],
  ["setup/default", "Setup"],
  ["licences/default", "Licences"],
]) {
  it(`has no axe violations on ${page} in either theme`, async () => {
    mount("#" + page);
    await screen.findByRole("heading", { name: title });
    for (const theme of ["light", "dark"]) {
      document.documentElement.dataset.theme = theme;
      const result = await axe.run(document, {
        rules: { "color-contrast": { enabled: true } },
      });
      expect(result.violations.map((v) => v.id)).toEqual([]);
    }
  });
}
it("updates setup results live and shows hostile strings as text", async () => {
  mount("#setup/default");
  fireEvent.change(screen.getByLabelText("Folder with your repositories"), {
    target: { value: "/root" },
  });
  fireEvent.change(screen.getByLabelText("Default repository"), {
    target: { value: "/root/" + hostile },
  });
  fireEvent.change(screen.getByLabelText("State folder"), {
    target: { value: "/state" },
  });
  fireEvent.change(screen.getByLabelText("Program"), {
    target: { value: "/bin/program" },
  });
  await screen.findByRole("tab", { name: "Environment file" });
  expect(screen.getByRole("tabpanel").textContent).toContain(hostile);
  expect(document.querySelector("img")).toBeNull();
  await userEvent.click(screen.getByRole("tab", { name: "systemd user unit" }));
  expect(screen.getByRole("tabpanel").textContent).toContain(
    'ExecStart="/bin/program"',
  );
  expect(decodeURIComponent(location.hash)).toContain("systemd user unit");
  fireEvent.change(screen.getByLabelText("Port"), { target: { value: "0" } });
  expect(screen.getByText("Enter an integer from 1 to 65535.")).toBeTruthy();
});

it("opens the command palette with the keyboard and navigates to a project", async () => {
  mount();
  await screen.findByText("The server is running and everything looks good");
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const search = await screen.findByRole("textbox", {
    name: "Search pages, projects and actions",
  });
  expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: "Beta" } });
  fireEvent.keyDown(search, { key: "Enter" });
  await screen.findByRole("heading", { name: "Beta" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(location.hash).toBe("#project/b");
});
it("rescans explicitly and reports the count or failure", async () => {
  mount();
  await screen.findByText("The server is running and everything looks good");
  const button = await screen.findByRole("button", { name: "Rescan folder" });
  await waitFor(() =>
    expect((button as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(button);
  await screen.findByText("Found 3 projects.");
  handler = (args) => {
    if (args.mode === "projects") throw Error("scan failed");
    return mock(args);
  };
  fireEvent.click(button);
  await screen.findByText(/Rescan failed/);
});
it("opens an expired cache entry from its hash using the server flag", async () => {
  const entry = JSON.stringify({ source: "memory", key: hostile });
  handler = (args) =>
    args.mode === "state_browser" && args.state_key
      ? {
          found: true,
          expired: true,
          value: { expires_at: "2100-01-01", text: hostile },
        }
      : mock(args);
  mount("#cache/a/" + encodeURIComponent(entry));
  await screen.findByText("Entry expired.");
  expect(
    calls.some(
      (c) =>
        c.mode === "state_browser" &&
        c.state_source === "memory" &&
        c.state_key === hostile,
    ),
  ).toBe(true);
});
it("pauses polling in a hidden tab and when manually paused", async () => {
  mount();
  await screen.findByText("The server is running and everything looks good");
  await screen.findByRole("button", { name: "Turn on usage statistics" });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: true,
  });
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  const count = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 5100));
  expect(calls.length).toBe(count);
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: false,
  });
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  fireEvent.click(screen.getByRole("button", { name: "Live · pause updates" }));
  await screen.findByRole("button", { name: "Updates paused" });
  const pausedCount = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 5100));
  expect(calls.length).toBe(pausedCount);
  Reflect.deleteProperty(document, "hidden");
}, 14000);
it("sign-in has no axe violations", async () => {
  unauthorized = true;
  mount();
  await screen.findByRole("heading", { name: "Sign in" });
  for (const theme of ["light", "dark"]) {
    document.documentElement.dataset.theme = theme;
    const result = await axe.run(document, {
      rules: { "color-contrast": { enabled: true } },
    });
    expect(result.violations.map((v) => v.id)).toEqual([]);
  }
});

it("marks the retained snapshot stale on the browser offline event", async () => {
  mount();
  await screen.findByText("The server is running and everything looks good");
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: false,
  });
  act(() => window.dispatchEvent(new Event("offline")));
  expect(screen.getByText(/Connection lost/)).toBeTruthy();
  expect(screen.getAllByText(hostile).length).toBeGreaterThan(0);
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  act(() => window.dispatchEvent(new Event("online")));
  await screen.findByText("The server is running and everything looks good");
  Reflect.deleteProperty(navigator, "onLine");
});

it("takes the operator from an observed watcher failure to project status", async () => {
  handler = (args) =>
    args.mode === "measurement_report"
      ? {
          metrics: {
            index_freshness: { dirty: true, watcher: { status: "failed" } },
          },
          matrix: { checks: [] },
        }
      : mock(args);
  mount("#project/a");
  await screen.findAllByText("File watcher failed");
  fireEvent.click(screen.getByRole("link", { name: "Overview" }));
  await screen.findByText(
    /The last report for .* showed that the file watcher failed/,
  );
  fireEvent.click(screen.getByRole("link", { name: "Open project" }));
  await screen.findByRole("heading", { name: hostile });
});

it("uses authoritative cache expiry in both the selected row and reader", async () => {
  handler = (args) =>
    args.mode === "state_browser" && !args.state_key
      ? {
          rows: [
            {
              key: hostile,
              type: "lookup",
              size_chars: 10,
              expires_at: "2000-01-01",
            },
          ],
        }
      : mock(args);
  mount("#cache/a");
  const row = await within(
    await screen.findByRole("listbox", { name: "cache entries" }),
  ).findByRole("option");
  expect(row.textContent).toContain("Expired");
  await userEvent.click(row);
  await screen.findByText(/"text":/);
  expect(row.textContent).not.toContain("Expired");
  expect(screen.queryByText(/· Expired/)).toBeNull();
  expect(screen.queryByText("Entry expired.")).toBeNull();
  expect(screen.getAllByText(/Not expired/)).toHaveLength(2);
});

it("normalizes network hostnames to the browser's serialized origin", () => {
  const host = "Server.Local";
  const origin = new URL(`http://${host}:8000`).origin;
  const result = setup({ ...fields, reach: "network", host });
  for (const output of [
    "Environment file",
    "systemd user unit",
    "Docker Compose",
  ] as const) {
    expect(result[output]).toContain(origin);
    expect(result[output]).toContain("server.local:8000");
    expect(result[output]).not.toContain(host);
  }
  for (const output of ["Codex", "Claude Code", "Generic MCP client"] as const)
    expect(result[output]).toContain(`${origin}/mcp`);
});

it("shows wiki refresh failures and distinguishes matching titles by owner and freshness", async () => {
  handler = (args) =>
    args.mode === "wiki" && args.action === "status"
      ? { generation: 1, chunk_count: 2, source_refresh: { status: "failed" } }
      : args.mode === "wiki_search" && args.wiki_scope === "all_authorized"
        ? {
            results: [
              {
                page_id: "same",
                project_id: "a",
                title: "Shared title",
                summary: "Same summary",
                source_status: "current",
              },
              {
                page_id: "same",
                project_id: "b",
                title: "Shared title",
                summary: "Same summary",
                source_status: "historical",
              },
            ],
          }
        : mock(args);
  mount("#wiki/a");
  await screen.findByText(/Source refresh: failed/);
  fireEvent.change(screen.getByLabelText("Scope"), {
    target: { value: "all_authorized" },
  });
  const rows = await screen.findAllByText("Shared title");
  expect(rows).toHaveLength(2);
  const options = within(
    screen.getByRole("listbox", { name: "wiki entries" }),
  ).getAllByRole("option");
  expect(options[0].textContent).toContain(hostile + " · Current");
  expect(options[1].textContent).toContain(
    "Beta · Historical",
  );
});

for (const page of ["overview", "project"])
  it(`reports and retries an initial active-project failure on ${page}`, async () => {
    handler = (args) => {
      if (args.mode === "active_projects") throw Error("active request failed");
      return mock(args);
    };
    mount(`#${page}/a`);
    await screen.findByText(
      /Active projects unavailable:.*active request failed/,
    );
    expect(
      screen.queryByText("The server is running and everything looks good"),
    ).toBeNull();
    expect(screen.queryByText("Not loaded")).toBeNull();
    expect(screen.queryByText("Checking project…")).toBeNull();
    if (page === "overview")
      expect(
        within(screen.getByRole("row", { name: /Beta/ })).getByText(
          "Unavailable",
        ),
      ).toBeTruthy();
    else expect(screen.getByText("Project status unavailable")).toBeTruthy();
    handler = mock;
    fireEvent.click(
      screen.getByRole("button", { name: "Retry project status" }),
    );
    if (page === "overview")
      await screen.findByText(
        "The server is running and everything looks good",
      );
    else await screen.findByText("Up to date");
    expect(screen.queryByText(/Active projects unavailable/)).toBeNull();
  });

it("contains keyboard focus in mobile navigation and restores it on dismissal", async () => {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query.includes("max-width"),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
  mount();
  await screen.findByText("The server is running and everything looks good");
  const user = userEvent.setup();
  const trigger = screen.getByRole("button", { name: "Menu" });
  trigger.focus();
  await user.keyboard("{Enter}");
  const dialog = await screen.findByRole("dialog", { name: "Navigation" });
  const close = within(dialog).getByRole("button", { name: "Close menu" });
  await waitFor(() => expect(document.activeElement).toBe(close));
  for (const theme of ["light", "dark"]) {
    document.documentElement.dataset.theme = theme;
    const result = await axe.run(document, {
      rules: { "color-contrast": { enabled: true } },
    });
    expect(result.violations.map((v) => v.id)).toEqual([]);
  }
  for (let i = 0; i < 12; i++) {
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
  }
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull(),
  );
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  await user.keyboard("{Enter}");
  await user.click(await screen.findByRole("button", { name: "Close menu" }));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it("restores cache source and selection across reload and browser Back", async () => {
  handler = (args) => {
    if (args.mode === "state_browser" && !args.state_key)
      return {
        rows: [
          {
            key:
              args.state_source === "memory" ? "Memory entry" : "Stored entry",
            type: "lookup",
            size_chars: 10,
          },
        ],
      };
    return mock(args);
  };
  let view = mount("#cache/a");
  await screen.findByText("Stored entry");
  fireEvent.change(screen.getByLabelText("Cache"), {
    target: { value: "memory" },
  });
  await screen.findByText("Memory entry");
  const memoryHash = location.hash;
  expect(memoryHash).toBe("#cache/a?source=memory");
  view.unmount();
  view = mount(memoryHash);
  await screen.findByText("Memory entry");
  expect((screen.getByLabelText("Cache") as HTMLSelectElement).value).toBe(
    "memory",
  );
  await userEvent.click(screen.getByRole("option", { name: /Memory entry/ }));
  await screen.findByRole("heading", { name: "Memory entry" });
  const readerHash = location.hash;
  expect(readerHash).toContain("?source=memory");
  view.unmount();
  mount(readerHash);
  await screen.findByRole("heading", { name: "Memory entry" });
  expect((screen.getByLabelText("Cache") as HTMLSelectElement).value).toBe(
    "memory",
  );
  act(() => history.back());
  await screen.findByText("Select an entry to read it.");
  expect(location.hash).toBe(memoryHash);
  expect(screen.getByText("Memory entry")).toBeTruthy();
  act(() => history.back());
  await screen.findByText("Stored entry");
  expect(location.hash).toBe("#cache/a");
  expect((screen.getByLabelText("Cache") as HTMLSelectElement).value).toBe(
    "stored",
  );
});

it("restores wiki scope and cross-project reader across reload and browser Back", async () => {
  handler = (args) => {
    if (args.mode === "wiki_search")
      return {
        results: [
          {
            page_id: "own",
            project_id: "a",
            title: "Own page",
            source_status: "current",
          },
          ...(args.wiki_scope === "all_authorized"
            ? [
                {
                  page_id: "peer",
                  project_id: "b",
                  title: "Peer page",
                  source_status: "current",
                },
              ]
            : []),
        ],
      };
    if (args.mode === "wiki_get")
      return {
        page: {
          title: args.project_id === "b" ? "Peer page" : "Own page",
          summary: "Details",
        },
      };
    return mock(args);
  };
  let view = mount("#wiki/a");
  await screen.findByText("Own page");
  fireEvent.change(screen.getByLabelText("Scope"), {
    target: { value: "all_authorized" },
  });
  await screen.findByText("Peer page");
  const allHash = location.hash;
  expect(allHash).toBe("#wiki/a?scope=all_authorized");
  view.unmount();
  view = mount(allHash);
  await screen.findByText("Peer page");
  expect((screen.getByLabelText("Scope") as HTMLSelectElement).value).toBe(
    "all_authorized",
  );
  await userEvent.click(screen.getByRole("option", { name: /Peer page/ }));
  await screen.findByRole("heading", { name: "Peer page" });
  const readerHash = location.hash;
  expect(readerHash).toContain("?scope=all_authorized");
  view.unmount();
  mount(readerHash);
  await screen.findByRole("heading", { name: "Peer page" });
  expect((screen.getByLabelText("Scope") as HTMLSelectElement).value).toBe(
    "all_authorized",
  );
  expect(await screen.findByRole("option", { name: /Peer page/ })).toBeTruthy();
  act(() => history.back());
  await screen.findByText("Select an entry to read it.");
  expect(location.hash).toBe(allHash);
  expect(screen.getByText("Peer page")).toBeTruthy();
  act(() => history.back());
  await waitFor(() => expect(screen.queryByText("Peer page")).toBeNull());
  expect(location.hash).toBe("#wiki/a");
  expect((screen.getByLabelText("Scope") as HTMLSelectElement).value).toBe(
    "selected_project",
  );
  await screen.findByText("Own page");
  expect(screen.queryByText("Peer page")).toBeNull();
});

it("emits canonical metadata URLs for normalized dot segments", () => {
  const publicBase = "https://Server.Example/a/..";
  const authorizationServer = "https://Auth.Example/a/../issuer";
  const result = setup({
    ...fields,
    reach: "network",
    publicBase,
    authorizationServer,
  });
  expect(setup({ ...fields, reach: "network" })["Environment file"]).toContain(
    'MCP_HTTP_AUTHORIZATION_SERVERS="https://auth.example"',
  );
  expect(result["Environment file"]).toContain(
    'MCP_HTTP_PUBLIC_BASE_URL="https://server.example"',
  );
  expect(result["Environment file"]).toContain(
    'MCP_HTTP_AUTHORIZATION_SERVERS="https://auth.example/issuer"',
  );
  for (const output of [
    "Environment file",
    "systemd user unit",
    "Docker Compose",
  ] as const) {
    expect(result[output]).toContain("https://server.example");
    expect(result[output]).toContain("https://auth.example/issuer");
    expect(result[output]).not.toContain("/a/..");
  }
  expect(() =>
    setup({
      ...fields,
      reach: "network",
      publicBase: "https://server.example/a/../path",
    }),
  ).toThrow();
  for (const suffix of ["?", "#"]) {
    expect(() =>
      setup({
        ...fields,
        reach: "network",
        publicBase: fields.publicBase + suffix,
      }),
    ).toThrow();
    expect(() =>
      setup({
        ...fields,
        reach: "network",
        authorizationServer: fields.authorizationServer + suffix,
      }),
    ).toThrow();
  }
});

it("issue 68: displays compact commit sections with readable metadata and a full reader", async () => {
  const commit = "0322b10" + "a".repeat(33);
  const raw = commit + "\nShared title\n\nExplain the change.\n src/file | 12 ++++\n image.png | Bin 0 -> 24 bytes\n 1 file changed, 12 insertions(+)\ndiff --git a/file b/file\n+Changed code";
  const result = (line: number, status: string) => ({
    page_id: "section-" + line,
    project_id: "b",
    title: "Shared title",
    source_kind: "git",
    source_status: status,
    summary: raw,
    sources: [{ commit }],
    reference: { kind: "wiki_source", source_id: "git-" + commit, project_id: "b", start_line: line, end_line: line + 10 },
  });
  handler = (args) => args.mode === "wiki_search"
    ? { results: [result(1, "historical"), result(12, "inapplicable")] }
    : args.reference
      ? {
          schema: "agent_wiki.source.v1",
          status: "resolved",
          source: {
            source_id: "git-" + commit,
            kind: "git",
            title: "Shared title",
            commit,
            freshness: "historical",
          },
          excerpt: raw,
          truncated: false,
          reference: args.reference,
          prompt_injection_signals: { detected: false },
        }
      : mock(args);
  mount("#wiki/a");
  const list = await screen.findByRole("listbox", { name: "wiki entries" });
  const rows = within(list).getAllByRole("option");
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain("Commit 0322b10 · Lines 1–11");
  expect(rows[1].textContent).toContain("Commit 0322b10 · Lines 12–22");
  expect(rows[0].textContent).toContain("Beta · Historical");
  expect(rows[1].textContent).toContain("Beta");
  expect(rows[1].textContent).not.toContain("inapplicable");
  for (const row of rows) {
    expect(row.textContent).not.toContain(commit);
    expect(row.textContent).not.toContain("file changed");
    expect(row.textContent).not.toContain("Bin 0");
    expect(row.textContent).not.toContain("diff --git");
    expect(row.querySelector(".wiki-excerpt")?.textContent).toContain("Explain the change.");
  }
  expect(readFileSync("src/style.css", "utf8")).toContain("-webkit-line-clamp: 2");
  await userEvent.click(rows[0]);
  await screen.findByText((_, element) => element?.tagName === "PRE" && element.textContent === raw);
  expect(screen.getAllByText("Beta · Historical")).toHaveLength(2);
});

it("issue 68: displays missing status measurements and omits unreported cache sizes", async () => {
  handler = (args) => args.mode === "cache_stats"
    ? { namespaces: { symbols: { entries: 1441 }, file: { entries: 1, bytes: 0 } } }
    : args.mode === "measurement_report"
      ? { ...mock(args), matrix: { checks: [{ key: "quality.noise_ratio", status: "insufficient" }] } }
      : mock(args);
  mount("#project/a");
  const check = await screen.findByRole("row", { name: /Unneeded results/ });
  expect(within(check).getByText("–")).toBeTruthy();
  expect(within(check).getByText("Not enough data")).toBeTruthy();
  expect(screen.getByText("Symbols · 1,441 entries")).toBeTruthy();
  expect(screen.getByText("Files · 1 entries · 0 B")).toBeTruthy();
});

it("issue 68: uses certain default names and distinguishes identical folder names", async () => {
  const entries = [
    { project_id: "project-11111111", name: "Shared folder", state: { state_key: "rust-v2" } },
    { project_id: "project-22222222", name: "Shared folder" },
  ];
  handler = (args) => ["projects", "cached_projects", "active_projects"].includes(args.mode)
    ? { projects: entries, count: entries.length } : mock(args);
  mount();
  expect(await screen.findByRole("link", { name: "Shared folder (11111111)" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Shared folder (22222222)" })).toBeTruthy();
  expect(screen.queryByText("Configured default repository")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /Switch project/ }));
  expect(screen.getByRole("menuitem", { name: "Shared folder (11111111)" })).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: "Shared folder (22222222)" })).toBeTruthy();
});

it("issue 74: extends colliding project ID suffixes", async () => {
  const entries = [
    { project_id: "repo-1234deadbeef", name: "Shared folder", state: { state_key: "rust-v2" } },
    { project_id: "repo-5678deadbeef", name: "Shared folder" },
    { project_id: "repo-abcdef01", name: "Shared folder" },
  ];
  handler = (args) => ["projects", "cached_projects", "active_projects"].includes(args.mode)
    ? { projects: entries, count: entries.length } : mock(args);
  mount();
  expect(await screen.findByRole("link", { name: "Shared folder (4deadbeef)" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Shared folder (8deadbeef)" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Shared folder (abcdef01)" })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: /Switch project/ }));
  expect(screen.getByRole("menuitem", { name: "Shared folder (4deadbeef)" })).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: "Shared folder (8deadbeef)" })).toBeTruthy();
});

it("issue 68: marks a vanished cache row and removes its lifetime from the reader", async () => {
  let found = false;
  let failList = false;
  handler = (args) => {
    if (args.mode !== "state_browser") return mock(args);
    if (args.state_key)
      return args.state_key === "vanished" && !found
        ? { found: false }
        : { found: true, expired: false, value: { text: "Available" } };
    if (failList) throw Error("List unavailable");
    return {
      rows: [
        { key: "vanished", type: "lookup", age_ms: 1000, remaining_ms: 60000 },
        { key: "other", type: "lookup" },
      ],
    };
  };
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: query === "(max-width: 860px)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
  mount("#cache/a");
  const row = () => screen.getByRole("option", { name: /vanished/ });
  await screen.findByRole("option", { name: /vanished/ });
  expect(row().textContent).toContain("Expires in 1 min");
  await userEvent.click(row());
  await screen.findByText("Entry expired or no longer cached.");
  expect(row().textContent).toContain("Gone");
  expect(screen.queryByText(/Expires in|1 s ago/)).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Back to list" }));
  await screen.findByText("Select an entry to read it.");
  expect(row().textContent).toContain("Gone");
  expect(row().textContent).not.toContain("Expires in");
  await userEvent.click(screen.getByRole("option", { name: /other/ }));
  await screen.findByRole("heading", { name: "other" });
  expect(row().textContent).toContain("Gone");

  // A later successful lookup clears the marker even without a list refresh.
  await userEvent.click(screen.getByRole("button", { name: "Back to list" }));
  found = true;
  await userEvent.click(row());
  await screen.findByRole("heading", { name: "vanished" });
  await waitFor(() => expect(row().textContent).not.toContain("Gone"));

  // Mark it missing again, then refresh the list.
  await userEvent.click(screen.getByRole("button", { name: "Back to list" }));
  found = false;
  await userEvent.click(row());
  await screen.findByText("Entry expired or no longer cached.");
  await userEvent.click(screen.getByRole("button", { name: "Back to list" }));
  expect(row().textContent).toContain("Gone");
  failList = true;
  await userEvent.click(screen.getByRole("button", { name: "Load entries" }));
  await screen.findByText("Showing last known entries.");
  expect(row().textContent).toContain("Gone");
  failList = false;
  await userEvent.click(screen.getByRole("button", { name: "Load entries" }));
  await waitFor(() => expect(row().textContent).toContain("Expires in 1 min"));
  expect(row().textContent).not.toContain("Gone");

  // Missing keys from stored entries do not mark in-memory entries as gone.
  await userEvent.click(row());
  await screen.findByText("Entry expired or no longer cached.");
  await userEvent.click(screen.getByRole("button", { name: "Back to list" }));
  fireEvent.change(screen.getByLabelText("Cache"), { target: { value: "memory" } });
  await waitFor(() => expect(row().textContent).toContain("Expires in 1 min"));
  expect(row().textContent).not.toContain("Gone");
});

it("issue 68: preserves Gone markers when older prefix requests finish late", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = {
    rows: [{ key: "lookup:vanished", type: "lookup", remaining_ms: 60000 }],
  };
  let finishObsolete: (value: typeof result) => void = () => {};
  let finishRefresh: (value: typeof result) => void = () => {};
  let delayRefresh = false;
  handler = (args) => {
    if (args.mode !== "state_browser") return mock(args);
    if (args.state_key) return { found: false };
    if (args.state_prefix === "lookup")
      return new Promise<typeof result>((resolve) => { finishObsolete = resolve; });
    if (args.state_prefix === "lookup:vanished" && delayRefresh)
      return new Promise<typeof result>((resolve) => { finishRefresh = resolve; });
    return result;
  };
  mount("#cache/a", client);
  const row = () => screen.getByRole("option", { name: /lookup:vanished/ });
  await screen.findByRole("option", { name: /lookup:vanished/ });
  const prefix = screen.getByLabelText("Type/key prefix");
  fireEvent.change(prefix, { target: { value: "lookup" } });
  await waitFor(() => expect(calls.some((c) => c.state_prefix === "lookup")).toBe(true));
  fireEvent.change(prefix, { target: { value: "lookup:vanished" } });
  await screen.findByRole("option", { name: /lookup:vanished/ });
  const currentList = ["browse", "cache", "a", "stored", "lookup:vanished", "selected_project", ""];
  const obsoleteList = ["browse", "cache", "a", "stored", "lookup", "selected_project", ""];

  // A refresh of even the current prefix may have started before the lookup.
  delayRefresh = true;
  await userEvent.click(screen.getByRole("button", { name: "Load entries" }));
  await waitFor(() => expect(client.getQueryState(currentList)?.fetchStatus).toBe("fetching"));
  await userEvent.click(row());
  await screen.findByText("Entry expired or no longer cached.");
  await userEvent.click(screen.getByRole("button", { name: "Back to list" }));
  expect(row().textContent).toContain("Gone");

  await act(async () => { finishObsolete(result); });
  await waitFor(() => expect(client.getQueryData(obsoleteList)).toEqual(result));
  expect(row().textContent).toContain("Gone");
  expect(row().textContent).not.toContain("Expires in");

  await act(async () => { finishRefresh(result); });
  await waitFor(() => expect(client.getQueryState(currentList)?.fetchStatus).toBe("idle"));
  expect(row().textContent).toContain("Gone");
  expect(row().textContent).not.toContain("Expires in");

  // A newer refresh of another prefix still cannot clear the current marker.
  fireEvent.change(prefix, { target: { value: "lookup" } });
  await waitFor(() => expect(client.getQueryState(obsoleteList)?.fetchStatus).toBe("fetching"));
  fireEvent.change(prefix, { target: { value: "lookup:vanished" } });
  await waitFor(() => expect(client.getQueryState(currentList)?.fetchStatus).toBe("fetching"));
  await act(async () => { finishObsolete(result); });
  await waitFor(() => expect(client.getQueryState(obsoleteList)?.fetchStatus).toBe("idle"));
  expect(row().textContent).toContain("Gone");

  // A response for the current prefix started after the lookup can clear it.
  await act(async () => { finishRefresh(result); });
  await waitFor(() => expect(row().textContent).toContain("Expires in 1 min"));
  expect(row().textContent).not.toContain("Gone");
});

it("issue 68: falls back to System when browser storage is blocked", async () => {
  const storage = vi.spyOn(window, "localStorage", "get").mockImplementation(() => { throw new DOMException("Blocked", "SecurityError"); });
  try {
    expect(() => window.eval(readFileSync("public/theme.js", "utf8"))).not.toThrow();
    expect(document.documentElement.dataset.theme).toBe("light");
    mount();
    const theme = await screen.findByLabelText("Theme");
    expect((theme as HTMLSelectElement).value).toBe("system");
    fireEvent.change(theme, { target: { value: "dark" } });
    expect((theme as HTMLSelectElement).value).toBe("system");
  } finally {
    storage.mockRestore();
  }
});

it("issue 68: announces a rejected token and focuses the field", async () => {
  unauthorized = true;
  mount();
  const field = await screen.findByLabelText("Bearer token");
  expect(screen.queryByText("This token was not accepted")).toBeNull();
  fireEvent.change(field, { target: { value: "incorrect" } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  const alert = await screen.findByText("This token was not accepted");
  expect(alert.getAttribute("role")).toBe("alert");
  const retry = screen.getByLabelText("Bearer token");
  expect(retry.getAttribute("aria-invalid")).toBe("true");
  expect(retry.getAttribute("aria-describedby")).toBe(alert.id);
  expect(document.activeElement).toBe(retry);
  fireEvent.change(retry, { target: { value: "secret" } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await screen.findByText("The server is running and everything looks good");
});
