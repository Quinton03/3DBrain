// Research panel: coord2region results (NeuroSynth/NeuroQuery) for a region,
// loaded in pages — show the first batch immediately, then "Load more".

import { el, getJSON } from "./api.js";

const PAGE = 12;
let reqToken = 0;
let state = null; // { region, items, offset, total, hasMore, coord, regionName, cached }

export async function showResearch(region) {
  const empty = el("researchEmpty");
  const panel = el("researchContent");
  if (!region) {
    empty.hidden = false; panel.hidden = true; panel.innerHTML = ""; state = null;
    return;
  }
  empty.hidden = true; panel.hidden = false;
  const token = ++reqToken;
  state = { region, items: [], offset: 0, total: 0, hasMore: false };
  panel.innerHTML = `<h3>${esc(region.name)}</h3><div class="spinner">Loading research…</div>`;
  fetchPage(token, 0);
}

async function fetchPage(token, offset) {
  const panel = el("researchContent");
  try {
    const r = await getJSON(
      `/api/research?atlas=${enc(state.region.atlas)}&region=${enc(state.region.region)}&offset=${offset}&limit=${PAGE}`
    );
    if (token !== reqToken) return;

    if (r.status === "preparing") {
      panel.innerHTML = `<h3>${esc(state.region.name)}</h3><div class="spinner">${esc(r.message || "Preparing…")}</div>`;
      setTimeout(() => { if (token === reqToken) fetchPage(token, 0); }, 15000);
      return;
    }
    if (!r || r.available === false) {
      panel.innerHTML = `<h3>${esc(state.region.name)}</h3><div class="muted small">${esc((r && r.error) || "no data")}</div>`;
      return;
    }
    const studies = r.studies || [];
    state.items.push(...studies);
    state.offset = offset + studies.length;
    state.total = r.total ?? state.items.length;
    state.hasMore = r.has_more ?? false;     // false against older servers (graceful)
    state.coord = r.coord;
    state.regionName = r.region_name || state.region.name;
    state.cached = r.cached;
    render();
  } catch (e) {
    if (token !== reqToken) return;
    panel.innerHTML = `<h3>${esc(state.region.name)}</h3><div class="muted small">Research unavailable: ${esc(e.message)}</div>`;
  }
}

function render() {
  const panel = el("researchContent");
  const coord = state.coord ? state.coord.map((v) => (+v).toFixed(0)).join(", ") : "—";
  let html = `<h3>${esc(state.regionName)}</h3>`;
  html += `<div class="muted small">MNI ${coord}${state.cached ? " · cached" : ""}</div>`;

  if (!state.items.length) {
    html += `<div class="muted small">No associated studies found.</div>`;
  } else {
    const capped = !state.hasMore && state.total > state.items.length;
    const suffix = capped ? ` · showing ${state.items.length}` : "";
    html += `<h4>${state.total} related stud${state.total === 1 ? "y" : "ies"}${suffix}</h4>`;
    html += `<div id="studyList">${state.items.map(studyHtml).join("")}</div>`;
    if (state.hasMore) {
      const remaining = Math.max(0, Math.min(state.total, 200) - state.items.length);
      html += `<button id="loadMore" class="loadmore">Load ${Math.min(PAGE, remaining) || PAGE} more${remaining ? ` (${remaining} left)` : ""}</button>`;
    }
  }
  panel.innerHTML = html;

  const lm = el("loadMore");
  if (lm) {
    lm.addEventListener("click", () => {
      const token = reqToken;
      lm.disabled = true;
      lm.textContent = "Loading…";
      fetchPage(token, state.offset);
    });
  }
}

function studyHtml(s) {
  const title = esc(s.title || "(untitled)");
  const link = s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">${title}</a>` : title;
  const meta = [s.year, s.source, s.pmid ? "PMID " + s.pmid : null].filter(Boolean).map(esc).join(" · ");
  return `<div class="study">${link}<div class="study-meta">${meta}</div></div>`;
}

function enc(s) { return encodeURIComponent(s); }
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
