import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { Api } from "./api";
import { UpdateNotice } from "./UpdateNotice";

const available = { state: "available", installed: "2.0.0", latest: "2.1.0", reason: "none" };
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("requests the available update, survives restart, and reloads when the version changes", async () => {
  const api = new Api();
  const post = vi.spyOn(api, "request").mockResolvedValue({});
  const refresh = vi.fn(async () => {});
  const reload = vi.fn();
  const view = render(<UpdateNotice api={api} status={available} serverVersion="2.0.0" refresh={refresh} reload={reload} />);
  expect(screen.getByText("Update available: 2.1.0")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Release notes" }).getAttribute("href")).toContain("/releases/tag/v2.1.0");
  fireEvent.click(screen.getByRole("button", { name: "Update now" }));
  expect(screen.getByText("Updating…")).toBeTruthy();
  expect(post).toHaveBeenCalledWith("/v1/update", { method: "POST" });
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  view.rerender(<UpdateNotice api={api} status={undefined} refresh={refresh} reload={reload} />);
  expect(screen.getByText("Updating…")).toBeTruthy();
  view.rerender(<UpdateNotice api={api} status={{...available, state: "updated", installed: "2.1.0"}} serverVersion="2.1.0" refresh={refresh} reload={reload} />);
  expect(await screen.findByText("Updated to 2.1.0")).toBeTruthy();
  expect(reload).toHaveBeenCalledTimes(1);
});

it("shows every update state and explains major releases and failures", async () => {
  const props = { api: new Api(), refresh: async () => {} };
  const view = render(<UpdateNotice {...props} status={{...available, state: "current"}} />);
  expect(view.container.textContent).toBe("");
  view.rerender(<UpdateNotice {...props} status={{...available, reason: "major"}} />);
  expect(screen.getByText("Major update. Run the updater with apply --major.")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Update now" }) as HTMLButtonElement).disabled).toBe(true);
  view.rerender(<UpdateNotice {...props} status={{...available, state: "updating"}} />);
  expect(screen.getByText("Updating…")).toBeTruthy();
  for (const [reason, explanation] of [
    ["check_failed", "Could not check the release."],
    ["verification_failed", "Could not download or verify the release."],
    ["replacement_failed", "Could not replace the installed files."],
    ["restart_failed", "Could not restart the service."],
    ["unhealthy", "The new version did not become healthy."],
  ]) {
    view.rerender(<UpdateNotice {...props} status={{...available, state: "failed", reason}} />);
    expect(screen.getByText("Update failed. " + explanation)).toBeTruthy();
  }
});

it("has accessible update controls", async () => {
  document.title = "Context Manager";
  document.documentElement.lang = "en";
  render(<main><UpdateNotice api={new Api()} status={available} refresh={async () => {}} /></main>);
  const result = await axe.run(document);
  expect(result.violations.map((violation) => violation.id)).toEqual([]);
});

it("reports a server that remains unreachable during the restart", () => {
  vi.useFakeTimers();
  render(<UpdateNotice api={new Api()} status={{...available, state: "updating"}}
    refresh={async () => {}} connectionLost />);
  expect(screen.getByText("Updating…")).toBeTruthy();
  act(() => vi.advanceTimersByTime(185000));
  expect(screen.getByText("Update failed. The server did not come back online.")).toBeTruthy();
});
