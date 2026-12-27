import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axe from "axe-core";
import { LicencesPage } from "./LicencesPage";

const longText = "<img src=x onerror=alert(1)>\n" + "Licence text.\n".repeat(500);
const notices = {
  components: [
    { id: "rust", name: "serde", version: "1.0.0", license: "MIT", copyright: "Copyright Fixture", texts: [0] },
    { id: "font", name: "IBM Plex", version: "2.0.0", license: "OFL-1.1", copyright: "Copyright IBM", texts: [1] },
  ],
  texts: ["First licence", longText],
};
function mount(response: Response) {
  vi.stubGlobal("fetch", vi.fn(async () => response));
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <main><LicencesPage /></main>
    </QueryClientProvider>,
  );
}
function release() {
  return mount(new Response(JSON.stringify(notices), { status: 200 }));
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("lists components with version and licence and selects plain text", async () => {
  const { container } = release();
  const list = await screen.findByRole("list", { name: "Components" });
  expect(within(list).getByRole("button", { name: "serde 1.0.0 · MIT" })).toBeTruthy();
  fireEvent.click(within(list).getByRole("button", { name: "IBM Plex 2.0.0 · OFL-1.1" }));
  const selected = screen.getByRole("article", { name: "Selected licence" });
  expect(selected.querySelectorAll("pre")[1].textContent).toBe(longText);
  expect(container.querySelector("img")).toBeNull();
});

it("searches component names, versions and licences", async () => {
  release();
  await screen.findByRole("button", { name: "serde 1.0.0 · MIT" });
  const search = screen.getByRole("searchbox", { name: "Search components" });
  for (const value of ["ibm", "2.0.0", "ofl-1.1"]) {
    fireEvent.change(search, { target: { value } });
    expect(screen.queryByRole("button", { name: "serde 1.0.0 · MIT" })).toBeNull();
    expect(screen.getByRole("button", { name: "IBM Plex 2.0.0 · OFL-1.1" })).toBeTruthy();
  }
  fireEvent.change(search, { target: { value: "unknown" } });
  expect(screen.getByText("No matching components.")).toBeTruthy();
});

it("explains when a build has no notices", async () => {
  mount(new Response(null, { status: 404 }));
  expect(await screen.findByText("Licence notices are only part of release builds.")).toBeTruthy();
});

it("has no axe violations with notices in either theme", async () => {
  document.title = "Context Manager";
  document.documentElement.lang = "en";
  release();
  await screen.findByRole("list", { name: "Components" });
  for (const theme of ["light", "dark"]) {
    document.documentElement.dataset.theme = theme;
    const result = await axe.run(document, { rules: { "color-contrast": { enabled: true } } });
    expect(result.violations.map((violation) => violation.id)).toEqual([]);
  }
});
