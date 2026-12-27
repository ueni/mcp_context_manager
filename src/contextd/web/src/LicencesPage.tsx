import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

type Component = {
  id: string;
  name: string;
  version: string;
  license: string;
  copyright: string;
  texts: number[];
};
type Notices = { components: Component[]; texts: string[] };

export function LicencesPage() {
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState("");
  const notices = useQuery({
    queryKey: ["licence-notices"],
    queryFn: async (): Promise<Notices | null> => {
      const response = await fetch("/ui/THIRD-PARTY.json");
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    },
    staleTime: Infinity,
  });
  const components = notices.data?.components ?? [];
  const filtered = components.filter((component) =>
    `${component.name} ${component.version} ${component.license}`
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  );
  const component = filtered.find((item) => item.id === selected) ?? filtered[0];
  return (
    <>
      <header><h1>Licences</h1></header>
      {notices.isPending && <p role="status">Loading licence notices…</p>}
      {notices.isError && <p role="alert">Could not load licence notices.</p>}
      {notices.data === null && <p>Licence notices are only part of release builds.</p>}
      {notices.data && (
        <section className="panel licence-notices">
          <label htmlFor="licence-search">Search components</label>
          <input id="licence-search" className="in" type="search" value={search}
            onChange={(event) => setSearch(event.target.value)} />
          <div className="licence-columns">
            <div>
              <ul aria-label="Components" className="licence-list">
                {filtered.map((item) => (
                  <li key={item.id}>
                    <button className="btn" aria-pressed={component?.id === item.id}
                      onClick={() => setSelected(item.id)}>
                      {item.name} {item.version} · {item.license}
                    </button>
                  </li>
                ))}
              </ul>
              {!filtered.length && <p>No matching components.</p>}
            </div>
            {component && (
              <article aria-label="Selected licence" className="licence-text">
                <h2>{component.name} {component.version}</h2>
                <p>{component.license}</p>
                <pre>{component.copyright}</pre>
                {component.texts.map((index) => <pre key={index}>{notices.data?.texts[index]}</pre>)}
              </article>
            )}
          </div>
        </section>
      )}
    </>
  );
}
