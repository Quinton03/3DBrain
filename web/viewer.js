// 3D brain viewer (NiiVue). Loads meshes for the selected atlas (shared
// fsaverage surfaces for cortical atlases; the atlas's own meshes for
// subcortical ones), colors them by per-vertex labels, and identifies the
// clicked/hovered region by projecting vertices to screen and picking the
// front-most one under the cursor — independent of NiiVue's click handling.

import { el } from "./api.js";

const NIIVUE_URL = "https://cdn.jsdelivr.net/npm/@niivue/niivue@0.57.0/+esm";
const SURF = "/data/surfaces";
const ATLAS = "/data/atlases";
const MEDIAL_GRAY = [70, 74, 82];
const HIT_RADIUS = 9;
const CLICK_MOVE_TOL = 5;

let nv = null;
let onPickCb = () => {};
let onHoverCb = () => {};
let currentSurface = "inflated";
let currentAtlasId = null;
let isSubcortical = false;

let activeHemis = ["lh", "rh"];        // hemispheres present in the current atlas
const meshIndex = { lh: -1, rh: -1 };  // index into nv.meshes
let loadedMeshKey = null;              // which mesh set is currently loaded
let atlasData = null;                  // index.json: {kind, hemis:{keys,names,colors}, regionMeta, vertexCounts}
const labels = { lh: null, rh: null }; // Uint16Array per-vertex region index

const projCache = { key: null, lh: null, rh: null };
const baseRgba = { lh: null, rh: null };
let selHemi = null;

// Hemisphere separation (mm pulled apart along x) + which hemis are shown.
// fsaverage inflated hemispheres are each centered at the origin (they overlap),
// so we separate them by default; pial/white/subcortex are already positioned.
const DEFAULT_INFLATED_GAP = 50;
let currentGap = 0;   // target gap
let appliedGap = 0;   // gap currently applied to the loaded meshes
let gapUserSet = false; // once the user moves the slider, stop auto-defaulting
const visibleHemis = new Set(["lh", "rh"]);

export async function initViewer({ onPick, onHover } = {}) {
  onPickCb = onPick || (() => {});
  onHoverCb = onHover || (() => {});
  const mod = await import(NIIVUE_URL);
  nv = new (mod.Niivue)({ backColor: [0.05, 0.06, 0.08, 1], show3Dcrosshair: false, isColorbar: false });
  window.nv = nv;
  nv.attachTo("gl");
  if (nv.sliceTypeRender !== undefined) nv.setSliceType(nv.sliceTypeRender);
  el("viewer-placeholder").style.display = "none";
  installPointerHandlers();
  window.__viewerPick = (px, py, W, H) => pickAtPixel(px, py, W, H); // for tests
  return nv;
}

// Load a mesh set (list of {hemi, url}); skip if already loaded.
async function ensureMeshes(meshKey, specs) {
  if (meshKey === loadedMeshKey) return;
  await nv.loadMeshes(specs.map((s) => ({ url: s.url })));
  meshIndex.lh = -1; meshIndex.rh = -1;
  nv.meshes.forEach((m, i) => {
    const u = (m.url || m.name || "").toString();
    if (u.includes("lh.")) meshIndex.lh = i;
    else if (u.includes("rh.")) meshIndex.rh = i;
  });
  loadedMeshKey = meshKey;
  projCache.key = null;
  // Fresh meshes load ungapped + visible; reapply the current split/visibility.
  appliedGap = 0;
  for (const h of ["lh", "rh"]) { const m = meshFor(h); if (m) m.visible = visibleHemis.has(h); }
  if (currentGap) _applyGap(currentGap);
}

function _applyGap(g) {
  const delta = g - appliedGap;
  if (!delta) return;
  for (const h of ["lh", "rh"]) {
    const m = meshFor(h);
    if (!m || !m.pts) continue;
    const sign = h === "lh" ? -1 : 1;
    const pts = m.pts;
    for (let i = 0; i < pts.length; i += 3) pts[i] += sign * delta;
    if (typeof m.updateMesh === "function") m.updateMesh(nv.gl);
  }
  appliedGap = g;
  projCache.key = null;
  nv.drawScene();
}

// Pull the hemispheres apart by `mm` (each moves along its side of the x-axis).
export function setHemisphereGap(mm) {
  gapUserSet = true;
  currentGap = +mm || 0;
  _applyGap(currentGap);
}

export function getCurrentGap() { return currentGap; }

function defaultGapFor(subcortical, surface) {
  return (!subcortical && surface === "inflated") ? DEFAULT_INFLATED_GAP : 0;
}

// Show 'both' | 'lh' | 'rh'.
export function setHemisphereView(mode) {
  visibleHemis.clear();
  if (mode === "lh" || mode === "rh") visibleHemis.add(mode);
  else { visibleHemis.add("lh"); visibleHemis.add("rh"); }
  for (const h of ["lh", "rh"]) { const m = meshFor(h); if (m) m.visible = visibleHemis.has(h); }
  nv.drawScene();
}

export async function loadAtlas(atlasId) {
  const idx = await (await fetch(`${ATLAS}/${atlasId}/index.json`)).json();
  atlasData = idx;
  currentAtlasId = atlasId;
  isSubcortical = idx.kind === "subcortical";
  activeHemis = Object.keys(idx.vertexCounts || { lh: 0, rh: 0 });
  if (!gapUserSet) currentGap = defaultGapFor(isSubcortical, currentSurface);

  let meshKey, specs;
  if (isSubcortical) {
    meshKey = `atlas:${atlasId}`;
    specs = activeHemis.map((h) => ({ hemi: h, url: `${ATLAS}/${atlasId}/${h}.mesh.gii` }));
  } else {
    meshKey = `cortex:${currentSurface}`;
    specs = ["lh", "rh"].map((h) => ({ hemi: h, url: `${SURF}/${h}.${currentSurface}.gii.gz` }));
  }
  await ensureMeshes(meshKey, specs);

  for (const h of activeHemis) {
    const buf = await (await fetch(`${ATLAS}/${atlasId}/${h}.labels.bin`)).arrayBuffer();
    labels[h] = new Uint16Array(buf);
  }
  selHemi = null;
  activeHemis.forEach(colorHemi);
}

export async function setSurface(surface) {
  currentSurface = surface;
  if (isSubcortical) return; // surface choice only applies to cortical atlases
  if (!gapUserSet) currentGap = defaultGapFor(false, surface);
  await ensureMeshes(`cortex:${surface}`, ["lh", "rh"].map((h) => ({ hemi: h, url: `${SURF}/${h}.${surface}.gii.gz` })));
  activeHemis.forEach(colorHemi);
}

export function getAtlasId() { return currentAtlasId; }
export function isSubcortexAtlas() { return isSubcortical; }
export function getLegend() { return atlasData?.legend || []; }

// All selectable regions in the current atlas: [{key, name, hemi}].
export function listRegions() {
  if (!atlasData) return [];
  const out = [];
  for (const h of activeHemis) {
    const hd = atlasData.hemis[h];
    if (!hd) continue;
    for (let i = 1; i < hd.keys.length; i++) out.push({ key: hd.keys[i], name: hd.names[i], hemi: h });
  }
  return out;
}

// Programmatically select a region by key (from the search box); highlights it.
export function selectRegionByKey(key) {
  if (!atlasData) return null;
  for (const h of activeHemis) {
    const keys = atlasData.hemis[h]?.keys;
    if (!keys) continue;
    const li = keys.indexOf(key);
    if (li > 0) {
      applySelection(h, li);
      const meta = atlasData.regionMeta[key] || {};
      return { atlas: currentAtlasId, region: key, name: atlasData.hemis[h].names[li] || key,
               coord: meta.centroidMNI || null, hemi: h };
    }
  }
  return null;
}

function meshFor(hemi) { const i = meshIndex[hemi]; return i >= 0 ? nv.meshes?.[i] : null; }

// ---- coloring ----

function colorHemi(hemi) {
  const mesh = meshFor(hemi);
  if (!mesh || !labels[hemi] || !atlasData?.hemis[hemi]) return;
  const colors = atlasData.hemis[hemi].colors;
  const lab = labels[hemi];
  const rgba = new Uint8Array(lab.length * 4);
  for (let i = 0; i < lab.length; i++) {
    const li = lab[i];
    const c = li === 0 ? MEDIAL_GRAY : (colors[li] || MEDIAL_GRAY);
    rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
  }
  baseRgba[hemi] = rgba;
  setMeshRgba(hemi, rgba);
}

function setMeshRgba(hemi, rgba) {
  const mesh = meshFor(hemi);
  if (!mesh) return;
  try {
    mesh.rgba255 = rgba;
    if (typeof mesh.updateMesh === "function") mesh.updateMesh(nv.gl);
    nv.drawScene();
  } catch (e) { console.warn("setMeshRgba failed", e); }
}

function applySelection(hemi, li) {
  if (selHemi && selHemi !== hemi && baseRgba[selHemi]) setMeshRgba(selHemi, baseRgba[selHemi]);
  if (!hemi || li == null) {
    if (selHemi && baseRgba[selHemi]) setMeshRgba(selHemi, baseRgba[selHemi]);
    selHemi = null;
    return;
  }
  const base = baseRgba[hemi], lab = labels[hemi];
  if (!base || !lab) return;
  const rgba = base.slice();
  for (let i = 0; i < lab.length; i++) {
    if (lab[i] === li) { rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 245; }
  }
  setMeshRgba(hemi, rgba);
  selHemi = hemi;
}

// ---- projection-based picking ----

function poseKey(W, H) {
  const s = nv.scene, p = s.pan2Dxyzmm || [0, 0, 0, 0];
  return [s.renderAzimuth, s.renderElevation, s.volScaleMultiplier,
          p[0], p[1], p[2], p[3], W, H, loadedMeshKey, currentAtlasId].join(",");
}

function ensureProjection(W, H) {
  const key = poseKey(W, H);
  if (key === projCache.key && projCache[activeHemis[0]]) return;
  const mvp = nv.calculateMvpMatrix(0, [0, 0, W, H], nv.scene.renderAzimuth, nv.scene.renderElevation)[0];
  for (const h of activeHemis) {
    const mesh = meshFor(h);
    if (!mesh) { projCache[h] = null; continue; }
    const pts = mesh.pts, n = pts.length / 3;
    const out = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const x = pts[i * 3], y = pts[i * 3 + 1], z = pts[i * 3 + 2];
      const w = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
      const cx = mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12];
      const cy = mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13];
      const cz = mvp[2] * x + mvp[6] * y + mvp[10] * z + mvp[14];
      out[i * 3] = 0.5 * (cx / w + 1) * W;
      out[i * 3 + 1] = 0.5 * (1 - cy / w) * H;
      out[i * 3 + 2] = cz / w;
    }
    projCache[h] = out;
  }
  projCache.key = key;
}

function pickAtPixel(px, py, Wover, Hover) {
  if (!atlasData) return null;
  const canvas = nv.gl.canvas;
  const W = Wover || canvas.width || canvas.clientWidth;
  const H = Hover || canvas.height || canvas.clientHeight;
  if (!W || !H) return null;
  ensureProjection(W, H);

  const R2 = HIT_RADIUS * HIT_RADIUS;
  let hit = { hemi: null, vi: -1, depth: Infinity };
  for (const h of activeHemis) {
    if (!visibleHemis.has(h)) continue; // don't pick a hidden hemisphere
    const s = projCache[h];
    if (!s) continue;
    const n = s.length / 3;
    for (let i = 0; i < n; i++) {
      const dx = s[i * 3] - px, dy = s[i * 3 + 1] - py;
      if (dx * dx + dy * dy < R2) {
        const depth = s[i * 3 + 2];
        if (depth < hit.depth) hit = { hemi: h, vi: i, depth };
      }
    }
  }
  if (hit.vi < 0) return null;

  const li = labels[hit.hemi][hit.vi];
  if (li === 0) return null;
  const hd = atlasData.hemis[hit.hemi];
  const key = hd.keys[li];
  const meta = (atlasData.regionMeta && atlasData.regionMeta[key]) || {};
  return {
    atlas: currentAtlasId, region: key, name: hd.names[li] || key,
    coord: meta.centroidMNI || null, hemi: hit.hemi, _li: li, _hemi: hit.hemi,
  };
}

function toBufferPixels(ev) {
  const canvas = nv.gl.canvas;
  const r = canvas.getBoundingClientRect();
  const sx = (canvas.width || r.width) / r.width;
  const sy = (canvas.height || r.height) / r.height;
  return [(ev.clientX - r.left) * sx, (ev.clientY - r.top) * sy, ev.clientX - r.left, ev.clientY - r.top];
}

function installPointerHandlers() {
  const canvas = nv.gl.canvas;
  let down = null;

  canvas.addEventListener("pointerdown", (ev) => {
    down = { x: ev.clientX, y: ev.clientY };
  });
  canvas.addEventListener("pointerup", (ev) => {
    if (!down) return;
    const moved = Math.hypot(ev.clientX - down.x, ev.clientY - down.y);
    down = null;
    if (moved > CLICK_MOVE_TOL) return; // a drag (rotation), not a click
    const [px, py] = toBufferPixels(ev);
    const region = pickAtPixel(px, py);
    applySelection(region ? region._hemi : null, region ? region._li : null);
    onPickCb(region);
  });

  let rafPending = false, lastMove = null;
  canvas.addEventListener("pointermove", (ev) => {
    lastMove = ev;
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      const [px, py, cssX, cssY] = toBufferPixels(lastMove);
      const region = pickAtPixel(px, py);
      onHoverCb(region, cssX, cssY);
      canvas.style.cursor = region ? "pointer" : "default";
    });
  });
  canvas.addEventListener("pointerleave", () => onHoverCb(null));
}
