// Git sync UI: status pill + manual Pull/Push/Sync-now, on-load auto-check,
// and periodic status polling. All real git happens in the companion.

import { el, getJSON, postJSON, toast, relTime } from "./api.js";

let onAfterSync = () => {};
let polling = null;

export function initSync(opts = {}) {
  onAfterSync = opts.onAfterSync || (() => {});

  el("btnPull").addEventListener("click", () => runOp("/api/git/pull", "Pulled"));
  el("btnPush").addEventListener("click", () => runOp("/api/git/push", "Pushed"));
  el("btnSyncNow").addEventListener("click", () => runOp("/api/sync/now", "Synced"));

  // On load: auto-check (pull if behind), then refresh + start polling.
  checkOnLoad();
  polling = setInterval(refreshStatus, 30000);
}

async function checkOnLoad() {
  setPill("⏳ checking…", "");
  try {
    const st = await getJSON("/api/sync/check");
    renderStatus(st);
    onAfterSync();
  } catch (e) {
    setPill("companion offline", "bad");
  }
}

export async function refreshStatus() {
  try {
    const st = await getJSON("/api/git/status");
    renderStatus(st);
  } catch (e) {
    setPill("companion offline", "bad");
  }
}

async function runOp(path, verb) {
  setButtons(false);
  setPill("⏳ " + verb.toLowerCase() + "…", "");
  try {
    const st = await postJSON(path, {});
    const res = st.result || {};
    if (res.error) {
      toast(`${verb} issue: ${res.error}`, "bad");
    } else {
      const bits = [];
      if (res.committed) bits.push("committed");
      if (res.pulled) bits.push("pulled" + (res.merged_notes ? " (merged notes)" : ""));
      if (res.pushed) bits.push("pushed");
      toast(`${verb}: ${bits.join(", ") || "nothing to do"}`, "good");
    }
    renderStatus(st);
    onAfterSync(); // notes may have changed from a pull/merge
  } catch (e) {
    toast(`${verb} failed: ${e.message}`, "bad");
    setPill("companion offline", "bad");
  } finally {
    setButtons(true);
  }
}

function setButtons(enabled) {
  for (const id of ["btnPull", "btnPush", "btnSyncNow"]) el(id).disabled = !enabled;
}

function setPill(text, kind) {
  const p = el("syncPill");
  p.textContent = text;
  p.className = "sync-pill" + (kind ? " " + kind : "");
}

function renderStatus(st) {
  if (!st || !st.is_repo) {
    setPill("not a git repo", "warn");
    return;
  }
  if (!st.has_remote) {
    setPill("no GitHub remote", "warn");
    return;
  }
  const parts = [];
  const branch = st.branch || "?";
  let kind = "good";
  if (st.behind) { parts.push(`↓${st.behind}`); kind = "warn"; }
  if (st.ahead) { parts.push(`↑${st.ahead}`); kind = "warn"; }
  if (st.notes_dirty) { parts.push("✎ unsaved"); kind = "warn"; }
  const sync = st.last_sync ? ` · synced ${relTime(st.last_sync)}` : "";
  const flags = parts.length ? " " + parts.join(" ") : " ✓";
  setPill(`${branch}${flags}${sync}`, kind);
  el("syncPill").title =
    `branch ${branch}\nahead ${st.ahead||0}, behind ${st.behind||0}\n` +
    `${st.last_commit || "no commits"}\nlast autosync: ${relTime(st.last_sync)}`;
}
