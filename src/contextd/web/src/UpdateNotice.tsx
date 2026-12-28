import { useEffect, useRef, useState } from "react";
import type { Api, Payload } from "./api";

const reasons: Record<string, string> = {
  check_failed: "Could not check the release.",
  verification_failed: "Could not download or verify the release.",
  replacement_failed: "Could not replace the installed files.",
  restart_failed: "Could not restart the service.",
  unhealthy: "The new version did not become healthy.",
};

const reloadPage = () => window.location.reload();

export function UpdateNotice({
  api,
  status,
  serverVersion,
  refresh,
  connectionLost = false,
  reload = reloadPage,
}: {
  api: Api;
  status?: Payload;
  serverVersion?: string;
  refresh: () => Promise<unknown>;
  connectionLost?: boolean;
  reload?: () => void;
}) {
  const [requested, setRequested] = useState(false);
  const [error, setError] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const initialVersion = useRef(serverVersion);
  useEffect(() => {
    if (!initialVersion.current) initialVersion.current = serverVersion;
    else if (serverVersion && serverVersion !== initialVersion.current) {
      initialVersion.current = serverVersion;
      reload();
    }
  }, [serverVersion, reload]);
  useEffect(() => {
    if (
      status?.state === "updated" ||
      status?.state === "failed" ||
      status?.state === "current" ||
      (status?.state === "available" && status.reason === "major")
    )
      setRequested(false);
  }, [status]);
  const updating = requested || status?.state === "updating";
  useEffect(() => {
    if (!updating) return;
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => window.clearInterval(timer);
  }, [updating, refresh]);
  useEffect(() => {
    if (!updating || !connectionLost) {
      setUnreachable(false);
      return;
    }
    const timer = window.setTimeout(() => setUnreachable(true), 185000);
    return () => window.clearTimeout(timer);
  }, [updating, connectionLost]);
  if (!updating && (!status || status.state === "current")) return null;
  const start = async () => {
    setError(false);
    setRequested(true);
    try {
      await api.request("/v1/update", { method: "POST" });
    } catch {
      setRequested(false);
      setError(true);
    }
    void refresh();
  };
  return (
    <div className="note">
      <p role="status">
        {unreachable
          ? "Update failed. The server did not come back online."
          : updating
            ? "Updating…"
            : status?.state === "available"
              ? "Update available: " + status.latest
              : status?.state === "updated"
                ? "Updated to " + status.installed
                : "Update failed. " + (reasons[status?.reason] ?? "Check the updater service.")}
      </p>
      {!updating && status?.state === "available" && (
        <>
          {status.reason === "major" ? (
            <>
              <button className="btn pri" disabled>
                Update now
              </button>
              <p>Major update. Run the updater with apply --major.</p>
            </>
          ) : (
            <button className="btn pri" onClick={() => void start()}>
              Update now
            </button>
          )}
          {" "}
          <a
            href={"https://github.com/ueni/mcp_context_manager/releases/tag/v" + status.latest}
            target="_blank"
            rel="noreferrer"
          >
            Release notes
          </a>
        </>
      )}
      {error && (
        <p role="alert">
          Could not request the update. Check that the updater is installed.
        </p>
      )}
    </div>
  );
}
