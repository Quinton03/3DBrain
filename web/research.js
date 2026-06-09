// Research panel: coord2region results (NeuroSynth/NeuroQuery) for a region.

import { el, getJSON } from "./api.js";

let reqToken = 0;

export async function showResearch(region) {
  const empty = el("researchEmpty");
  const panel = el("researchContent");
  if (!region) {
    empty.hidden = false;
    panel.hidden = true;
    panel.innerHTML = "";
    return;
  }
  empty.hidden = true;
  panel.hidden = false;
  const token = ++reqToken;
  panel.innerHTML = `<div class="spinner">Loading research for <b>${escape(region.name)}</b>…</div>`;

  try {
    const r = await getJSON(
      `/api/research?atlas=${encodeURIComponent(region.atlas)}&region=${encodeURIComponent(region.region)}`
    );
    if (token !== reqToken) return; // a newer region was clicked
    render(panel, r, region);
  } catch (e) {
    if (token !== reqToken) return;
    panel.innerHTML = `<div class="muted">Research unavailable: ${escape(e.message)}</div>`;
  }
}

function render(panel, r, region) {
  if (r && r.status === "preparing") {
    panel.innerHTML = `<h3>${escape(region.name)}</h3>
      <div class="spinner">${escape(r.message || "Preparing research database…")}</div>`;
    const token = reqToken;
    setTimeout(() => { if (token === reqToken) showResearch(region); }, 15000);
    return;
  }
  if (!r || r.available === false) {
    const hint = r && r.error ? r.error : "no data";
    panel.innerHTML = `<h3>${escape(region.name)}</h3>
      <div class="muted small">${escape(hint)}</div>`;
    return;
  }
  const coord = r.coord ? r.coord.map((v) => (+v).toFixed(0)).join(", ") : "—";
  const studies = r.studies || [];
  const labels = r.labels || {};

  let html = `<h3>${escape(r.region_name || region.name)}</h3>`;
  html += `<div class="muted small">MNI ${coord}${r.cached ? " · cached" : ""}</div>`;

  const labelKeys = Object.keys(labels);
  if (labelKeys.length) {
    html += `<div class="tags">` +
      labelKeys.map((k) => `<span class="tag">${escape(k)}: ${escape(String(labels[k]))}</span>`).join("") +
      `</div>`;
  }

  if (!studies.length) {
    html += `<div class="muted small">No associated studies found within ${r.radius_mm || ""}mm.</div>`;
  } else {
    const total = r.total ?? studies.length;
    const cap = total > studies.length ? ` (showing top ${studies.length})` : "";
    html += `<h4>${total} related stud${total === 1 ? "y" : "ies"}${cap}</h4>`;
    html += studies.map(studyHtml).join("");
  }
  panel.innerHTML = html;
}

function studyHtml(s) {
  const title = escape(s.title || "(untitled)");
  const link = s.url
    ? `<a href="${escape(s.url)}" target="_blank" rel="noopener">${title}</a>`
    : title;
  const meta = [s.authors, s.year, s.source].filter(Boolean).map(escape).join(" · ");
  return `<div class="study">${link}<div class="study-meta">${meta}</div></div>`;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
