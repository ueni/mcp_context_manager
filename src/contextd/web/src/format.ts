import type { Payload } from "./api";
export function number(value: unknown) {
  return typeof value === "number" ? value.toLocaleString("en") : "Unavailable";
}
export function size(value: unknown) {
  if (typeof value !== "number") return "Unavailable";
  const unit = Math.min(
    3,
    Math.max(0, Math.floor(Math.log10(Math.max(1, value)) / 3)),
  );
  return `${Number((value / 1000 ** unit).toFixed(unit ? 1 : 0))} ${["B", "KB", "MB", "GB"][unit]}`;
}
export const labels: Record<string, string> = {
  "telemetry.context_pack.samples": "Context packs measured",
  "tokens.context_pack.compression_factor_est": "Compression",
  "tokens.context_pack.saved_est": "Tokens saved",
  "quality.required_anchor_recall": "Relevant files found",
  "quality.noise_ratio": "Unneeded results",
};
export function measurement(check: Payload) {
  const state =
    (
      {
        pass: "Good",
        fail: "Needs attention",
        insufficient: "Not enough data",
      } as Record<string, string>
    )[check.status] ?? "Unavailable";
  const value =
    check.current == null
      ? "Unavailable"
      : check.unit === "ratio"
        ? `${Math.round(check.current * 100)}%`
        : check.unit === "factor"
          ? `${Number(check.current.toFixed(1))} × smaller`
          : number(check.current);
  return { label: labels[check.key] ?? check.key, state, value };
}
export function pruneResult(result: Payload) {
  const count =
    (result.lookup_removed ?? 0) +
    (result.deferred_removed ?? 0) +
    (result.reference_removed ?? 0);
  return count
    ? `Removed ${count} expired ${count === 1 ? "entry" : "entries"}.`
    : "Nothing to remove.";
}

export function watcherState(status: unknown) {
  switch (status) {
    case "healthy":
      return "Watching for file changes";
    case "starting":
      return "File watcher is starting";
    case "failed":
      return "File watcher failed";
    case "unloaded":
      return "Not loaded";
    default:
      return "File watcher status unavailable";
  }
}

export function duration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} d`;
}
