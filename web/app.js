// App orchestrator: tabs, sync, notes, the 3D viewer, and region selection.

import { el, getJSON } from "./api.js";
import { initSync } from "./sync.js";
import { initNotes, reloadNotes, setRegion } from "./notes.js";
import { initViewer, loadAtlas, setSurface, getAtlasId, isSubcortexAtlas, listRegions, selectRegionByKey, getLegend, setHemisphereGap, setHemisphereView, getCurrentGap } from "./viewer.js";
import { showResearch } from "./research.js";

const App = { config: null, selectedRegion: null };
window.App = App;

document.addEventListener("DOMContentLoaded", init);

async function init() {
  setupTabs();
  initSync({ onAfterSync: reloadNotes });
  await initNotes();

  try {
    App.config = await getJSON("/api/config");
  } catch (e) {
    note("Companion not reachable — start companion/run.command.");
    return;
  }
  await setupViewer(App.config);
  setupSearch();
  setupExport();
  setupLegend();
}

function setupSearch() {
  const input = el("regionSearch");
  const results = el("regionSearchResults");
  if (!input) return;
  const render = () => {
    const q = input.value.trim().toLowerCase();
    if (!q) { results.hidden = true; results.innerHTML = ""; return; }
    const matches = listRegions().filter((r) => r.name.toLowerCase().includes(q)).slice(0, 20);
    results.hidden = false;
    if (!matches.length) { results.innerHTML = `<div class="res res-sub">no match</div>`; return; }
    results.innerHTML = matches
      .map((m) => `<div class="res" data-key="${encodeURIComponent(m.key)}">${esc(m.name)} <span class="res-sub">${m.hemi}</span></div>`)
      .join("");
    results.querySelectorAll(".res[data-key]").forEach((node) => {
      node.addEventListener("click", () => {
        const region = selectRegionByKey(decodeURIComponent(node.dataset.key));
        if (region) onRegionPicked(region);
        input.value = ""; results.hidden = true;
      });
    });
  };
  input.addEventListener("input", render);
  input.addEventListener("focus", render);
  document.addEventListener("click", (e) => {
    if (!input.parentElement.contains(e.target)) results.hidden = true;
  });
}

function setupExport() {
  const btn = el("exportNotes");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    let notes;
    try { notes = await getJSON("/api/notes"); } catch { return; }
    const blob = new Blob([notesToMarkdown(notes)], { type: "text/markdown" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "brain-notes.md";
    a.click();
    URL.revokeObjectURL(a.href);
  });
}

function notesToMarkdown(notes) {
  const liveOf = (arr) => (arr || []).filter((n) => !n.deleted);
  const lines = ["# 3D Brain notes", ""];
  const g = liveOf(notes.global);
  if (g.length) { lines.push("## General notes", ""); g.forEach((n) => lines.push(`- ${n.text}`)); lines.push(""); }
  const regions = notes.regions || {};
  const keys = Object.keys(regions).filter((k) => liveOf(regions[k]).length).sort();
  if (keys.length) {
    lines.push("## Region notes", "");
    keys.forEach((k) => { lines.push(`### ${k}`); liveOf(regions[k]).forEach((n) => lines.push(`- ${n.text}`)); lines.push(""); });
  }
  return lines.join("\n");
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function setupTabs() {
  const tabs = document.querySelectorAll(".tab");
  tabs.forEach((tab) => tab.addEventListener("click", () => activateTab(tab.dataset.tab)));
}

function activateTab(name) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === "panel-" + name));
}

async function setupViewer(cfg) {
  const atlasSel = el("atlasSelect");
  const subtypeSel = el("subtypeSelect");
  const surfaceSel = el("surfaceSelect");

  if (!cfg.has_data || !cfg.atlases?.length) {
    atlasSel.innerHTML = "<option>no atlas data — run build_data.py</option>";
    note("No atlas data yet. Run data/build_data.py (the launcher does this on first run).");
    return;
  }

  try {
    await initViewer({ onPick: onRegionPicked, onHover });
  } catch (e) {
    note("3D viewer failed to load: " + e.message);
    return;
  }

  // Group atlases into families (Atlas selector) + variants (Subtype selector).
  const families = [];
  const byFamily = {};
  for (const a of cfg.atlases) {
    const fam = a.family || a.label;
    if (!byFamily[fam]) { byFamily[fam] = []; families.push(fam); }
    byFamily[fam].push(a);
  }
  const fillSubtypes = (fam) => {
    const variants = byFamily[fam] || [];
    subtypeSel.innerHTML = variants.map((a) => `<option value="${a.id}">${a.variant || a.label}</option>`).join("");
    subtypeSel.disabled = variants.length <= 1;
  };

  atlasSel.innerHTML = families.map((f) => `<option value="${f}">${f}</option>`).join("");
  fillSubtypes(families[0]);
  atlasSel.disabled = false;
  surfaceSel.disabled = false;

  atlasSel.addEventListener("change", async () => {
    fillSubtypes(atlasSel.value);
    clearSelection();
    await loadAtlasAndSync(subtypeSel.value);
  });
  subtypeSel.addEventListener("change", async () => {
    clearSelection();
    await loadAtlasAndSync(subtypeSel.value);
  });
  surfaceSel.addEventListener("change", async () => {
    await setSurface(surfaceSel.value);
    el("splitRange").value = getCurrentGap();
  });

  // Hemisphere view + split controls.
  const hemiSel = el("hemiSelect"), splitRange = el("splitRange");
  hemiSel.disabled = false;
  splitRange.disabled = false;
  hemiSel.addEventListener("change", () => setHemisphereView(hemiSel.value));
  let splitRaf = false;
  splitRange.addEventListener("input", () => {
    if (splitRaf) return;
    splitRaf = true;
    requestAnimationFrame(() => { splitRaf = false; setHemisphereGap(splitRange.value); });
  });

  await loadAtlasAndSync(subtypeSel.value);
}

function onRegionPicked(region) {
  selectRegion(region);
  showResearch(region);
  if (region) activateTab("region");
}

function onHover(region, cssX, cssY) {
  const lbl = el("hoverLabel");
  if (!region) { lbl.hidden = true; return; }
  lbl.hidden = false;
  lbl.textContent = region.name;
  lbl.style.left = cssX + "px";
  lbl.style.top = cssY + "px";
}

async function loadAtlasAndSync(id) {
  await loadAtlas(id);
  // Surface (inflated/pial/white) only applies to cortical atlases.
  el("surfaceSelect").disabled = isSubcortexAtlas();
  el("splitRange").value = getCurrentGap();  // reflect the auto/default separation
  renderLegend();
}

function setupLegend() {
  const head = el("legendHead");
  if (head) head.addEventListener("click", () => el("legend").classList.toggle("collapsed"));
}

function renderLegend() {
  const box = el("legend"), body = el("legendBody"), title = el("legendTitle");
  const legend = getLegend();
  if (!legend.length) { box.hidden = true; return; }
  box.hidden = false;
  title.textContent = `Legend · ${legend.length}`;
  // Long legends (e.g. Glasser 360) start collapsed.
  box.classList.toggle("collapsed", legend.length > 40);
  body.innerHTML = legend.map((e) =>
    `<div class="legend-row"><span class="legend-swatch" style="background:rgb(${e.color[0]},${e.color[1]},${e.color[2]})"></span><span title="${esc(e.label)}">${esc(e.label)}</span></div>`
  ).join("");
}

function clearSelection() {
  selectRegion(null);
  showResearch(null);
}

export function selectRegion(region) {
  App.selectedRegion = region;
  if (!region) {
    setRegion(null, null);
    el("regionEmpty").hidden = false;
    el("regionInfo").hidden = true;
    return;
  }
  setRegion(`${region.atlas}/${region.region}`, region.name);
  el("regionEmpty").hidden = true;
  el("regionInfo").hidden = false;
  el("regionName").textContent = region.name;
  el("regionAtlas").textContent = region.atlas;
  el("regionId").textContent = region.region;
  el("regionCoord").textContent = region.coord ? region.coord.map((v) => (+v).toFixed(1)).join(", ") : "—";
}
window.selectRegion = selectRegion;

function note(msg) {
  const ph = el("viewer-placeholder");
  if (ph) {
    ph.style.display = "flex";
    ph.innerHTML = `<h2>3D brain viewer</h2><p>${msg}</p>`;
  }
}
