export function networkHostname(value: string): string | undefined {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(value)) return undefined;
  try {
    return new URL(`http://${value}`).hostname;
  } catch {
    return undefined;
  }
}
export function validHttps(value: string, originOnly: boolean) {
  try {
    const url = new URL(value);
    return (
      value === value.trim() &&
      !/[\x00-\x20\x7f,?#]/.test(value) &&
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (!originOnly || url.pathname === "/")
    );
  } catch {
    return false;
  }
}
export type SetupFields = {
  root: string;
  repository: string;
  port: string;
  state: string;
  program: string;
  reach: string;
  host: string;
  publicBase: string;
  authorizationServer: string;
};
export function setup({
  root,
  repository,
  port,
  state,
  program,
  reach,
  host,
  publicBase,
  authorizationServer,
}: SetupFields): Record<string, string> {
  for (const path of [root, repository, state, program]) {
    if (
      !path.startsWith("/") ||
      /[\x00-\x1f\x7f]/.test(path) ||
      path.split("/").some((part) => part === ".." || part === ".")
    )
      throw new Error(
        "Use absolute paths without control characters or dot segments.",
      );
  }
  if (/[,=:]/.test(root) || root.trim() !== root)
    throw new Error(
      "Repository folder cannot contain root-list or mapping separators or trailing whitespace.",
    );
  root = root.replace(/\/+$/, "") || "/";
  if (
    repository !== root &&
    !repository.startsWith(root === "/" ? "/" : root + "/")
  )
    throw new Error("Default repository must be inside the repository folder.");
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw new Error("Port must be an integer from 1 to 65535.");
  port = String(Number(port));
  const originPort = port === "80" ? "" : ":" + port;
  const network = reach === "network";
  const normalizedHost = networkHostname(host);
  if (network && !normalizedHost)
    throw new Error("Enter a network hostname or IPv4 address.");
  if (
    network &&
    (!validHttps(publicBase, true) || !validHttps(authorizationServer, false))
  )
    throw new Error("Enter valid HTTPS metadata URLs.");
  const metadataOrigin = network ? new URL(publicBase).origin : "";
  // An issuer supplied as a bare HTTPS origin need not acquire a trailing
  // slash. Preserve that distinction while canonicalizing paths and authority.
  const metadataAuthorizationServer = network
    ? /^https:\/\/[^/\\]+$/i.test(authorizationServer)
      ? new URL(authorizationServer).origin
      : new URL(authorizationServer).href
    : "";
  const networkHost = normalizedHost ?? "127.0.0.1";
  const hosts = ["localhost", "127.0.0.1", ...(network ? [networkHost] : [])];
  const origins = [
    ...hosts.map((host) => "http://" + host + originPort),
    ...(network ? [metadataOrigin] : []),
  ].join(",");
  const allowedHosts = [
    ...hosts.flatMap((h) => [h, h + ":" + port]),
    ...(network ? [new URL(metadataOrigin).host] : []),
  ];
  const env = {
    MCP_TRANSPORT: "streamable-http",
    HOST: network ? "0.0.0.0" : "127.0.0.1",
    PORT: port,
    REPO_PATH: repository,
    MCP_CONTEXT_ALLOWED_ROOTS: root,
    MCP_CONTEXT_STATE_DIR: state,
    MCP_HTTP_WEB_UI: "1",
    MCP_HTTP_ALLOWED_ORIGINS: origins,
    ...(network
      ? {
          MCP_HTTP_BEARER_TOKEN: "REPLACE_WITH_RANDOM_TOKEN",
          MCP_HTTP_ALLOWED_HOSTS: allowedHosts.join(","),
          MCP_HTTP_PUBLIC_BASE_URL: metadataOrigin,
          MCP_HTTP_AUTHORIZATION_SERVERS: metadataAuthorizationServer,
        }
      : {}),
  };
  const quote = (value: string) =>
    '"' + value.replace(/[\\"$]/g, (c) => "\\" + c) + '"';
  const unitQuote = (value: string) =>
    '"' + value.replace(/[\\"]/g, (c) => "\\" + c).replace(/%/g, "%%") + '"';
  const yaml = (value: string) => JSON.stringify(value.replace(/\$/g, "$$$$"));
  const relative = repository.slice(root.length).replace(/^\/+/, "");
  const containerEnv = {
    ...env,
    HOST: "0.0.0.0",
    PORT: "8000",
    REPO_PATH: "/workspace-roots" + (relative ? "/" + relative : ""),
    MCP_CONTEXT_ROOT_MAPPINGS: root + "=/workspace-roots",
    MCP_CONTEXT_STATE_DIR: "/state",
    MCP_HTTP_ALLOWED_HOSTS: [
      ...new Set([...allowedHosts, "127.0.0.1:8000"]),
    ].join(","),
  };
  const url =
    "http://" + (network ? networkHost : "127.0.0.1") + originPort + "/mcp";
  const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  const updater = [
    "python3",
    shellQuote(program.slice(0, program.lastIndexOf("/") + 1) + "mcp_context_update.py"),
    "--bin-dir", shellQuote(program.slice(0, program.lastIndexOf("/")) || "/"),
    "--state-dir", shellQuote(state),
    "--health-url", shellQuote("http://127.0.0.1:" + port + "/healthz"),
    "install",
  ].join(" ");
  return {
    "Environment file": Object.entries(env)
      .map(([k, v]) => k + "=" + quote(v))
      .join("\n"),
    "systemd user unit":
      "[Unit]\nDescription=Context manager\n[Service]\nExecStart=" +
      unitQuote(program.replace(/\$/g, "$$$$")) +
      "\n" +
      Object.entries(env)
        .map(([k, v]) => "Environment=" + unitQuote(k + "=" + v))
        .join("\n") +
      "\n[Install]\nWantedBy=default.target",
    ...(program.endsWith("/mcp-context-manager")
      ? { "Manual updates": updater, "Automatic updates": updater + " --auto" }
      : { Updates: "Updates require a program named mcp-context-manager." }),
    "Docker Compose":
      "services:\n  context:\n    image: mcp-context-manager:local\n    environment:\n" +
      Object.entries(containerEnv)
        .map(([k, v]) => "      " + k + ": " + yaml(v))
        .join("\n") +
      "\n    ports:\n      - " +
      yaml((network ? "0.0.0.0:" : "127.0.0.1:") + port + ":8000") +
      "\n    volumes:\n      - type: bind\n        source: " +
      yaml(root) +
      "\n        target: /workspace-roots\n        read_only: true\n      - type: bind\n        source: " +
      yaml(state) +
      "\n        target: /state",
    Codex:
      "[mcp_servers.mcp-context-manager]\nurl = " +
      JSON.stringify(url) +
      (network ? '\nbearer_token_env_var = "MCP_HTTP_BEARER_TOKEN"' : ""),
    "Claude Code":
      "claude mcp add --transport http mcp-context-manager " +
      url +
      (network
        ? ' --header "Authorization: Bearer REPLACE_WITH_RANDOM_TOKEN"'
        : ""),
    "Generic MCP client": JSON.stringify(
      {
        mcpServers: {
          "mcp-context-manager": {
            type: "http",
            url,
            ...(network
              ? {
                  headers: {
                    Authorization: "Bearer REPLACE_WITH_RANDOM_TOKEN",
                  },
                }
              : {}),
          },
        },
      },
      null,
      2,
    ),
  };
}
