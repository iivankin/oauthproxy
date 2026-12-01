export const dashboardRefreshScript = `
  const accountRows = byId("dashboard-accounts");
  const activity = byId("dashboard-activity");
  const refreshStatus = byId("dashboard-refresh-status");
  let pendingRefresh;

  const updatePart = (name, snapshot, bind) => {
    const node = byId("dashboard-" + name);
    const version = snapshot.versions[name];
    if (node.dataset.version === version || typeof snapshot.parts[name] !== "string") return;
    node.innerHTML = snapshot.parts[name];
    node.dataset.version = version;
    bind?.(node);
  };
  const updateTime = (id, value) => {
    const time = byId(id).querySelector("time");
    time.dateTime = value;
    time.textContent = localTime(value);
  };
  const refreshDashboard = (afterChange = false) => {
    // A refresh already in flight can predate a successful account action.
    if (pendingRefresh) return afterChange ? pendingRefresh.then(() => refreshDashboard(true)) : pendingRefresh;
    const url = "/dashboard?refresh=1&activity=" + encodeURIComponent(activity.dataset.version);
    pendingRefresh = fetch(url, { mode: "same-origin", signal: AbortSignal.timeout(20000) })
      .then(async response => {
        if (!response.ok) throw new Error("Refresh failed (" + response.status + ")");
        const snapshot = await response.json();
        if (!accountRows.querySelector("[data-pending]") &&
            (afterChange || !accountRows.querySelector("details[open]"))) {
          updatePart("accounts", snapshot, node => {
            formatTimes(node);
            bindQuotaResets(node);
            bindDeletes(node);
          });
        }
        for (const name of ["summary", "errors", "traffic"]) updatePart(name, snapshot);
        updatePart("activity", snapshot, bindTokenUsage);
        updateTime("dashboard-updated", snapshot.updated);
        updateTime("dashboard-since", snapshot.since);
        refreshStatus.textContent = "";
      })
      .catch(() => { refreshStatus.textContent = " · Refresh failed"; })
      .finally(() => { pendingRefresh = undefined; });
    return pendingRefresh;
  };

  byId("dashboard-refresh").addEventListener("click", event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void refreshDashboard();
  });
  setInterval(() => { if (!document.hidden) void refreshDashboard(); }, 30000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refreshDashboard();
  });
`;
