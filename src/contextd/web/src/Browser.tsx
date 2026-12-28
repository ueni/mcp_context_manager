import { useEffect, useRef, useState } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { ListBox, ListBoxItem } from "react-aria-components";
import {
  Api,
  AuthenticationRequired,
  expired,
  selector,
  type Payload,
  type Project,
} from "./api";
import { size, duration } from "./format";
const limit = 100;
type MissingCacheEntry = { key: string; observedAt: number };
let missingObservation = 0;
function cacheSummary(
  row: Payload,
  authoritativeExpiry?: boolean,
  gone = false,
) {
  const parts = [row.type ?? row.namespace ?? row.schema];
  if (gone) return [...parts, "Gone"].filter(Boolean).join(" · ");
  if (typeof row.size_chars === "number") parts.push(size(row.size_chars));
  if (row.type !== "file") {
    if (row.age_ms != null) parts.push(`${duration(row.age_ms)} ago`);
    else if (row.updated_at ?? row.created_at)
      parts.push(row.updated_at ?? row.created_at);
    if (authoritativeExpiry ?? expired(row)) parts.push("Expired");
    else if (row.remaining_ms != null)
      parts.push(`Expires in ${duration(row.remaining_ms)}`);
    else if (row.type === "git_diff") parts.push("Until the file changes");
    else if (authoritativeExpiry === false) parts.push("Not expired");
    else if (row.expires_at) parts.push(`Expires ${row.expires_at}`);
  }
  return parts.filter(Boolean).join(" · ");
}
function wikiFreshness(status: string) {
  return ({
    current: "Current",
    historical: "Historical",
    unverified: "Unverified",
    stale_or_unverified: "Out of date or unverified",
    superseded: "Superseded",
    archived: "Archived",
  } as Record<string, string>)[status];
}
function wikiMetadata(row: Payload, projects: Project[]) {
  const id = row.project_id ?? row.reference?.project_id;
  return [
    projects.find((p) => p.project_id === id)?.name ?? id,
    wikiFreshness(row.source_status ?? row.source?.freshness ?? row.status),
  ].filter(Boolean).join(" · ");
}
function wikiSection(row: Payload) {
  const ref = row.reference;
  if (ref?.kind !== "wiki_source") return undefined;
  const commit = row.sources?.[0]?.commit ?? row.applicability?.commit;
  const source = commit ? `Commit ${commit.slice(0, 7)}` : undefined;
  const range = ref.start_line != null
    ? `Lines ${ref.start_line}–${ref.end_line ?? ref.start_line}`
    : undefined;
  const offset = ref.start_line === ref.end_line && ref.start_byte != null
    ? `Byte ${ref.start_byte}`
    : undefined;
  return [source, range, offset].filter(Boolean).join(" · ");
}
function wikiExcerpt(row: Payload) {
  const summary = String(row.summary ?? row.description ?? "");
  if (row.source_kind !== "git") return summary;
  // Git source excerpts contain the original show header, stats and patch.
  // Keep the commit message, or plain changed text from a later section.
  const metadata =
    /^(?:[a-f0-9]{40,64}$|diff --git |index |--- |\+\+\+ |@@|\\ No newline|(?:new|deleted) file mode|old mode|new mode|Binary files)/;
  const statistics =
    /^\s*(?:.*\s\|\s+(?:\d+|Bin\b)|\d+ files? changed|create mode |delete mode |mode change )/;
  return summary.split("\n")
    .filter(
      (line) => !metadata.test(line.trim()) &&
        !statistics.test(line) &&
        line.trim() !== row.title,
    )
    .map((line) => line.replace(/^[+ -]/, "").trim())
    .filter(Boolean)
    .join(" ");
}
function Raw({ value }: { value: unknown }) {
  const content =
    typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
  return (
    <pre>
      {content.length > 20000
        ? content.slice(0, 20000) + "\n[Display truncated]"
        : content}
    </pre>
  );
}
function parameterRows(
  schema: Payload,
  root = schema,
  prefix = "",
  depth = 0,
): string[][] {
  if (!schema || depth > 12) return [];
  const dereference = (v: Payload): Payload =>
    v.$ref?.startsWith("#/")
      ? (v.$ref
          .slice(2)
          .split("/")
          .reduce((o: Payload, k: string) => o?.[k], root) ?? v)
      : v;
  schema = dereference(schema);
  return Object.entries(schema.properties ?? {}).flatMap(([name, raw]) => {
    const original = raw as Payload,
      value = dereference(original),
      alternatives: Payload[] = value.anyOf ?? value.oneOf ?? [],
      path = prefix + name,
      types =
        value.type ??
        alternatives.map((v) => dereference(v).type ?? "object").join(" | "),
      allowed =
        value.enum ??
        alternatives.flatMap(
          (v) =>
            dereference(v).enum ?? (v.const === undefined ? [] : [v.const]),
        );
    return [
      [
        path,
        Array.isArray(types) ? types.join(" | ") : types || "object",
        (schema.required ?? []).includes(name) ? "Yes" : "No",
        JSON.stringify(original.default ?? value.default) ?? "—",
        allowed.length ? JSON.stringify(allowed) : "—",
      ],
      ...[value, ...alternatives].flatMap((child) => [
        ...parameterRows(child, root, path + ".", depth + 1),
        ...(dereference(child).items
          ? parameterRows(
              dereference(child).items,
              root,
              path + "[].",
              depth + 1,
            )
          : []),
      ]),
    ];
  });
}
function WikiPage({
  result,
  resolve,
  projects,
}: {
  result: Payload;
  projects: Project[];
  resolve: (reference: Payload) => void;
}) {
  const page = result.page ?? result.content ?? result;
  if (result.status === "missing")
    return <p>Page or source expired or no longer available.</p>;
  return (
    <>
      {(page.prompt_injection_signals?.detected ||
        result.prompt_injection_signals?.detected) && (
        <p className="note">
          Warning: prompt-injection signal detected in this content.
        </p>
      )}
      <h2>{page.title ?? result.source?.title ?? "Wiki detail"}</h2>
      <p>{wikiMetadata({ ...page, ...result }, projects)}</p>
      {result.excerpt !== undefined ? (
        <>
          <Raw value={result.excerpt} />
          {result.truncated && <p>Source excerpt truncated.</p>}
        </>
      ) : (
        <>
          <p>{page.summary}</p>
          <h3>Claims</h3>
          {(page.claims ?? [])
            .slice(0, limit)
            .map((claim: Payload, i: number) => (
              <article key={i}>
                <p>{claim.status ?? "Unverified"}</p>
                <p>{claim.text}</p>
                {(claim.citations ?? [])
                  .slice(0, limit)
                  .map((citation: Payload, j: number) => {
                    const source = (page.sources ?? []).find(
                      (s: Payload) =>
                        (s.id ?? s.source_id) === citation.source_id,
                    );
                    const reference = {
                      ...(result.citation_references ?? []).find(
                        (r: Payload) => r.id === citation.source_id,
                      )?.reference,
                    };
                    const location = citation.location ?? source?.location;
                    const rangeKeys = [
                      "start_line",
                      "end_line",
                      "start_byte",
                      "end_byte",
                    ];
                    if (!source?.sha256 || !reference.kind)
                      return (
                        <p key={j}>
                          Citation {citation.source_id} (source unavailable)
                        </p>
                      );
                    if (
                      source.sha256 !== reference.sha256 &&
                      rangeKeys.some((k) => location?.[k] != null)
                    )
                      return (
                        <p key={j}>
                          Citation {citation.source_id}: exact location
                          unavailable in the redacted source.
                        </p>
                      );
                    for (const k of rangeKeys)
                      if (location?.[k] != null) reference[k] = location[k];
                    return (
                      <button
                        key={j}
                        className="btn"
                        onClick={() => resolve(reference)}
                      >
                        Open citation {citation.source_id}
                      </button>
                    );
                  })}
              </article>
            ))}
          <h3>Revision history</h3>
          {(result.history ?? [])
            .slice(0, limit)
            .map((r: Payload, i: number) => (
              <p key={i}>
                Revision {r.revision} · {r.updated_at}
              </p>
            ))}
        </>
      )}
      <details>
        <summary>Technical details</summary>
        <Raw value={result} />
      </details>
    </>
  );
}
export function Browser({
  page,
  api,
  id,
  entry,
  browseMode,
  onEntry,
  onAuth,
  polling,
  projects,
}: {
  projects: Project[];
  page: "cache" | "wiki" | "tools";
  api: Api;
  id: string;
  entry: string;
  browseMode: string | null;
  onEntry: (id: string, mode?: string) => void;
  onAuth: () => void;
  polling: number | false;
}) {
  const client = useQueryClient();
  let selection: Payload = {};
  try {
    const decoded = JSON.parse(entry);
    if (decoded && typeof decoded === "object") selection = decoded;
  } catch {
    /* Invalid or empty link. */
  }
  // The hash is the source of truth for the list mode. Older cache links
  // carried the source only inside the entry, so retain that fallback.
  const source =
    page === "cache" && (browseMode === "memory" || browseMode === "stored")
      ? browseMode
      : selection.source === "memory"
        ? "memory"
        : "stored";
  const scope =
    page === "wiki" && browseMode === "all_authorized"
      ? "all_authorized"
      : "selected_project";
  const [prefix, setPrefix] = useState(""),
    [filter, setFilter] = useState(""),
    [sort, setSort] = useState("age"),
    [query, setQuery] = useState(""),
    [search, setSearch] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const readerRef = useRef<HTMLDivElement>(null);
  const priorEntry = useRef(entry);
  const args = selector(id);
  const missingCacheScope = ["missing-cache-keys", id, source];
  const missingCacheKey = [...missingCacheScope, prefix];
  const missingCache = useQuery<MissingCacheEntry[]>({
    queryKey: missingCacheKey,
    queryFn: skipToken,
    enabled: false,
    initialData: [],
  });
  const list = useQuery<Payload>({
    queryKey: ["browse", page, id, source, prefix, scope, search],
    retry: false,
    refetchOnWindowFocus: Boolean(polling),
    refetchOnReconnect: Boolean(polling),
    refetchInterval: (query) =>
      query.state.status === "error" ? polling : false,
    queryFn: async (context) => {
      if (page === "cache") {
        const observedBeforeRequest = missingObservation;
        const result = await api.admin("state_browser", {
          ...args,
          state_source: source,
          state_prefix: prefix,
          max_entries: limit,
        });
        // This response refreshes only its own prefix and cannot invalidate
        // missing observations made after the request started.
        if (!context.signal.aborted)
          client.setQueryData<MissingCacheEntry[]>(
            missingCacheKey,
            (missing = []) =>
              missing.filter((item) => item.observedAt > observedBeforeRequest),
          );
        return result;
      }
      return page === "wiki"
        ? api.tool("context_lookup", {
            ...args,
            mode: "wiki_search",
            wiki_scope: scope,
            query: search,
            max_results: limit,
          })
        : {
            tools: await api.mcp("tools/list"),
            resources: await api.mcp("resources/list"),
          };
    },
  });
  const wikiStatus = useQuery({
    queryKey: ["wiki-status", id],
    queryFn: () => api.admin("wiki", { ...args, action: "status" }),
    enabled: page === "wiki",
    retry: false,
    refetchOnWindowFocus: Boolean(polling),
    refetchOnReconnect: Boolean(polling),
    refetchInterval: (query) =>
      query.state.status === "error" ? polling : false,
  });
  const rows: Payload[] =
    page === "cache"
      ? (list.data?.rows ?? [])
          .filter((r: Payload) =>
            JSON.stringify(r).toLowerCase().includes(filter.toLowerCase()),
          )
          .sort((a: Payload, b: Payload) =>
            sort === "size"
              ? (b.size_chars ?? 0) - (a.size_chars ?? 0)
              : (a.age_ms ?? Infinity) - (b.age_ms ?? Infinity),
          )
      : page === "wiki"
        ? (list.data?.results ?? [])
        : [
            ...(list.data?.tools?.tools ?? []).map((r: Payload) => ({
              ...r,
              kind: "tool",
            })),
            ...(list.data?.resources?.resources ?? []).map((r: Payload) => ({
              ...r,
              kind: "resource",
            })),
          ];
  const key = (r: Payload) =>
    JSON.stringify(
      page === "cache"
        ? { source, key: r.key }
        : page === "wiki"
          ? {
              project_id: r.project_id,
              page_id: r.page_id,
              reference: r.reference,
            }
          : { kind: r.kind, name: r.name, uri: r.uri },
    );
  const { citation, ...baseSelection } = selection;
  const selectedKey = entry ? JSON.stringify(baseSelection) : "";
  const selected = rows.find((r) => key(r) === selectedKey);
  const detail = useQuery<Payload>({
    queryKey: ["reader", page, id, source, entry],
    enabled: Boolean(
      entry && (page !== "tools" || selected || selection.kind === "resource"),
    ),
    retry: false,
    refetchOnWindowFocus: Boolean(polling),
    refetchOnReconnect: Boolean(polling),
    refetchInterval: (query) =>
      query.state.status === "error" ? polling : false,
    queryFn: async (context) => {
      if (page === "cache") {
        const result = await api.admin("state_browser", {
          ...args,
          state_source: source,
          state_key: selection.key,
        });
        // Retain missing entries independently of the selected reader and the
        // list request's success or failure.
        if (
          !context.signal.aborted &&
          typeof result.found === "boolean" &&
          typeof selection.key === "string"
        ) {
          const observedAt = ++missingObservation;
          client.setQueriesData<MissingCacheEntry[]>(
            { queryKey: missingCacheScope },
            (missing = []) => {
              const remaining = missing.filter(
                (item) => item.key !== selection.key,
              );
              return result.found
                ? remaining
                : [...remaining, { key: selection.key, observedAt }];
            },
          );
        }
        return result;
      }
      if (page === "wiki") {
        const ref =
          citation ??
          (selection.reference?.kind === "wiki_source"
            ? selection.reference
            : undefined);
        return ref
          ? api.tool("result_reference_resolve", {
              reference: ref,
              project_id: ref.project_id,
            })
          : api.tool("context_lookup", {
              mode: "wiki_get",
              path: selection.page_id,
              project_id: selection.project_id,
            });
      }
      return selection.kind === "resource"
        ? api.mcp("resources/read", { uri: selection.uri })
        : Promise.resolve(selected ?? {});
    },
  });
  useEffect(() => {
    if (
      [list.error, detail.error, wikiStatus.error].some(
        (e) => e instanceof AuthenticationRequired,
      )
    )
      onAuth();
  }, [list.error, detail.error, wikiStatus.error, onAuth]);
  useEffect(() => {
    if (
      priorEntry.current !== entry &&
      matchMedia("(max-width: 860px)").matches
    ) {
      if (entry) readerRef.current?.focus();
      else
        listRef.current?.querySelector<HTMLElement>("[role=listbox]")?.focus();
    }
    priorEntry.current = entry;
  }, [entry]);
  const selectedExpiry =
    typeof detail.data?.expired === "boolean" ? detail.data.expired : undefined;
  const selectedGone = page === "cache" && detail.data?.found === false;
  const select = (
    value: string,
    mode: string | undefined = page === "cache"
      ? source
      : page === "wiki"
        ? scope
        : undefined,
  ) => {
    onEntry(value, mode);
  };
  return (
    <>
      <header>
        <h1>
          {page === "cache" ? "Cache" : page === "wiki" ? "Wiki" : "Tools"}
        </h1>
        <p className="mute">
          {page === "cache"
            ? "What the server currently remembers."
            : page === "wiki"
              ? "Shared knowledge from commits, notes and documents."
              : "What connected AI clients can call."}
        </p>
      </header>
      <section className="panel">
        {page === "cache" && (
          <div className="tools">
            <label>
              Cache
              <select
                className="in"
                value={source}
                onChange={(e) => {
                  select("", e.target.value);
                }}
              >
                <option value="stored">Stored entries</option>
                <option value="memory">In-memory entries</option>
              </select>
            </label>
            <label>
              Sort
              <select
                className="in"
                value={sort}
                onChange={(e) => setSort(e.target.value)}
              >
                <option value="age">Newest first</option>
                <option value="size">Largest first</option>
              </select>
            </label>
            <label>
              Type/key prefix
              <input
                className="in"
                value={prefix}
                onChange={(e) => {
                  setPrefix(e.target.value);
                  select("");
                }}
              />
            </label>
            <label>
              Filter displayed entries
              <input
                className="in"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </label>
            <button className="btn" onClick={() => void list.refetch()}>
              Load entries
            </button>
          </div>
        )}
        {page === "wiki" && (
          <div className="tools">
            <label>
              Scope
              <select
                className="in"
                value={scope}
                onChange={(e) => {
                  select("", e.target.value);
                }}
              >
                <option value="selected_project">This project</option>
                <option value="all_authorized">All projects</option>
              </select>
            </label>
            <form
              className="acts"
              onSubmit={(e) => {
                e.preventDefault();
                setSearch(query);
                select("");
              }}
            >
              <label>
                Search wiki
                <input
                  className="in"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
              <button className="btn">Search</button>
            </form>
            {wikiStatus.data && (
              <p>
                Generation {wikiStatus.data.generation} ·{" "}
                {wikiStatus.data.chunk_count} sections · Source refresh:{" "}
                {wikiStatus.data.source_refresh?.status ?? "Unavailable"}
              </p>
            )}
          </div>
        )}
        <div className={`split ${entry ? "reading" : ""}`}>
          <div className="list" ref={listRef}>
            {list.isError && list.data && (
              <p role="status">Showing last known entries.</p>
            )}
            {list.isPending ? (
              <p>Loading…</p>
            ) : list.isError && !list.data ? (
              <p role="alert">{String(list.error.message)}</p>
            ) : !rows.length ? (
              <p>No matching entries.</p>
            ) : (
              <ListBox
                aria-label={`${page} entries`}
                selectionMode="single"
                selectionBehavior="replace"
                selectedKeys={selectedKey ? [selectedKey] : []}
                onSelectionChange={(keys) => {
                  if (keys !== "all") select(String([...keys][0] ?? ""));
                }}
              >
                {rows.slice(0, limit).map((r) => (
                  <ListBoxItem
                    className={`row ${selectedKey === key(r) ? "current" : ""}`}
                    id={key(r)}
                    key={key(r)}
                    textValue={String(r.title ?? r.name ?? r.key ?? r.page_id)}
                  >
                    <b>{r.title ?? r.name ?? r.key ?? r.page_id}</b>
                    <small className={page === "wiki" ? "wiki-excerpt" : undefined}>
                      {page === "cache"
                        ? cacheSummary(
                            r,
                            selectedKey === key(r) ? selectedExpiry : undefined,
                            missingCache.data?.some((item) => item.key === r.key),
                          )
                        : page === "wiki" ? wikiExcerpt(r) : r.description}
                    </small>
                    {page === "wiki" && (
                      <>
                        {wikiSection(r) && <small>{wikiSection(r)}</small>}
                        <small>{wikiMetadata(r, projects)}</small>
                      </>
                    )}
                    {page === "cache" && r.preview && (
                      <small>{String(r.preview).slice(0, 200)}</small>
                    )}
                  </ListBoxItem>
                ))}
              </ListBox>
            )}
            {(list.data?.truncated || rows.length > limit) && (
              <p>List truncated. More entries may exist.</p>
            )}
          </div>
          <div className="read" ref={readerRef} tabIndex={-1}>
            {detail.isError && detail.data && (
              <p role="status">Showing last known entry.</p>
            )}
            <button className="btn reader-back" onClick={() => select("")}>
              Back to list
            </button>
            {!entry ? (
              <p>Select an entry to read it.</p>
            ) : page === "tools" &&
              !selected &&
              selection.kind !== "resource" &&
              !list.isPending ? (
              <p>Entry no longer available.</p>
            ) : detail.isPending ? (
              <p>Loading…</p>
            ) : detail.isError && !detail.data ? (
              <p role="alert">{detail.error.message}</p>
            ) : (
              detail.data &&
              (page === "cache" ? (
                <>
                  <h2>{selection.key}</h2>
                  {selected && (
                    <p className="mute">
                      {cacheSummary(selected, selectedExpiry, selectedGone)}
                    </p>
                  )}
                  {!detail.data.found ? (
                    <p>Entry expired or no longer cached.</p>
                  ) : (
                    <>
                      {expired(detail.data) && <p>Entry expired.</p>}
                      <Raw value={detail.data.value} />
                    </>
                  )}
                </>
              ) : page === "wiki" ? (
                <>
                  {citation && (
                    <button className="btn" onClick={() => select(selectedKey)}>
                      Back to wiki page
                    </button>
                  )}
                  <WikiPage
                    result={detail.data}
                    projects={projects}
                    resolve={(reference) =>
                      select(
                        JSON.stringify({
                          ...baseSelection,
                          citation: reference,
                        }),
                      )
                    }
                  />
                </>
              ) : selected?.kind === "tool" ? (
                <>
                  <h2>{selected.name}</h2>
                  <p>{selected.description}</p>
                  <table>
                    <thead>
                      <tr>
                        {[
                          "Parameter",
                          "Type",
                          "Required",
                          "Default",
                          "Allowed values",
                        ].map((label) => (
                          <th key={label}>{label}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {parameterRows(selected.inputSchema)
                        .slice(0, limit)
                        .map((r, i) => (
                          <tr key={i}>
                            {r.map((v, j) => (
                              <td key={j}>{v}</td>
                            ))}
                          </tr>
                        ))}
                    </tbody>
                  </table>
                  <details>
                    <summary>Raw schema</summary>
                    <Raw value={selected.inputSchema} />
                  </details>
                </>
              ) : (
                <Raw value={detail.data} />
              ))
            )}
          </div>
        </div>
      </section>
    </>
  );
}
