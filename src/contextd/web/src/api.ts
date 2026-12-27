// MCP payloads are dynamic JSON; the operator only reads documented fields.
export type Payload = Record<string, any>;
export type Project = {
  project_id: string;
  name: string;
  source?: string;
  state?: { state_key?: string };
  git?: { head?: string; is_repo?: boolean };
};
export class AuthenticationRequired extends Error {}
export class Api {
  private sequence = 0;
  constructor(private token = "") {}
  async request(path: string, options: RequestInit = {}): Promise<Payload> {
    const headers = new Headers(options.headers);
    if (this.token) headers.set("Authorization", "Bearer " + this.token);
    const response = await fetch(path, {
      ...options,
      headers,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (response.status === 401)
      throw new AuthenticationRequired("Sign in required.");
    if (!response.ok) throw new Error("HTTP " + response.status);
    return response.json();
  }
  async mcp(method: string, params: Payload = {}): Promise<Payload> {
    const version = "2026-07-28";
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": version,
      "Mcp-Method": method,
    };
    if (method === "tools/call") headers["Mcp-Name"] = params.name;
    if (method === "resources/read") headers["Mcp-Name"] = params.uri;
    const result = await this.request("/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++this.sequence,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientInfo": {
              name: "operator-ui",
              version: "1.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    if (result.error || result.result?.isError)
      throw new Error(
        result.error?.message ||
          result.result.content?.[0]?.text ||
          "Tool failed",
      );
    return result.result;
  }
  async tool(name: string, args: Payload): Promise<Payload> {
    return JSON.parse(
      (await this.mcp("tools/call", { name, arguments: args })).content[0].text,
    );
  }
  admin(mode: string, args: Payload = {}) {
    return this.tool("context_admin", { mode, ...args });
  }
}
export const selector = (id: string) =>
  id === "default" ? {} : { project_id: id };
export async function projectDetails(api: Api, id: string) {
  const args = selector(id);
  const [index, cache] = await Promise.all([
    api.admin("index_status", args),
    api.admin("cache_stats", args),
  ]);
  const report = await api.admin("measurement_report", args);
  return { index, cache, report };
}
export class Discovery {
  private last = -Infinity;
  private pending?: Promise<Payload>;
  constructor(private api: Api) {}
  load(overview: boolean, force = false) {
    if (this.pending) return this.pending;
    if (
      force ||
      this.last === -Infinity ||
      (overview && Date.now() - this.last >= 60000)
    ) {
      this.last = Date.now();
      this.pending = this.api
        .admin("projects", { max_entries: 1000 })
        .finally(() => {
          this.pending = undefined;
        });
      return this.pending;
    }
    return this.api.admin("cached_projects", { max_entries: 1000 });
  }
}
export function expired(entry: Payload, now = Date.now()): boolean {
  if (typeof entry.expired === "boolean") return entry.expired;
  if (typeof entry.value?.expired === "boolean") return entry.value.expired;
  const value = entry.value ?? entry;
  const expiry =
    value.expires_at_unix_seconds != null
      ? value.expires_at_unix_seconds * 1000
      : Date.parse(value.expires_at);
  return expiry <= now;
}
