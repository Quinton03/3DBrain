// 3D brain viewer (NiiVue). Loads meshes for the selected atlas (shared
// fsaverage surfaces for cortical atlases; the atlas's own meshes for
// subcortical ones), colors them by per-vertex labels, and identifies the
// clicked/hovered region by ray–triangle intersection against the visible
// surface (occlusion-correct, independent of NiiVue's click handling).

import { el } from "./api.js";

const NIIVUE_URL = "https://cdn.jsdelivr.net/npm/@niivue/niivue@0.57.0/+esm";
const SURF = "/data/surfaces";
const ATLAS = "/data/atlases";
const MEDIAL_GRAY = [70, 74, 82];
const CLICK_MOVE_TOL = 5;
// fsaverage inflated hemispheres are each centered at the origin (they overlap),
// so inflated always gets this base separation; the user "Split" amount adds to it.
const INFLATED_BASE_GAP = 50;

let nv = null;
let onPickCb = () => {};
let onHoverCb = () => {};
let currentSurface = "inflated";
let currentAtlasId = null;
let isSubcortical = false;

let activeHemis = ["lh", "rh"];
const meshIndex = { lh: -1, rh: -1 };
let loadedMeshKey = null;
let atlasData = null;
const labels = { lh: null, rh: null };

const projCache = { key: null, mvp: null, lh: null, rh: null };
const baseRgba = { lh: null, rh: null };
let selHemi = null;

// Hemisphere separation: userGap (slider, persists across surface/atlas changes)
// + a surface-dependent base; appliedGap is what's currently baked into the meshes.
let userGap = 0;
let appliedGap = 0;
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
  window.__viewerPick = (px, py, W, H) => pickAtPixel(px, py, W, H);
  return nv;
}

// ---- mesh loading + hemisphere separation ----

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
  appliedGap = 0; // fresh meshes load ungapped
  for (const h of ["lh", "rh"]) { const m = meshFor(h); if (m) m.visible = visibleHemis.has(h); }
  reapplyGap();
}

function baseGap() { return (!isSubcortical && currentSurface === "inflated") ? INFLATED_BASE_GAP : 0; }
function totalGap() { return baseGap() + userGap; }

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

function reapplyGap() { _applyGap(totalGap()); }

export function setHemisphereGap(mm) { userGap = +mm || 0; reapplyGap(); }
export function getCurrentGap() { return userGap; }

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
  await ensureMeshes(`cortex:${surface}`, ["lh", "rh"].map((h) => ({ hemi: h, url: `${SURF}/${h}.${surface}.gii.gz` })));
  activeHemis.forEach(colorHemi);
}

export function getAtlasId() { return currentAtlasId; }
export function isSubcortexAtlas() { return isSubcortical; }
export function getLegend() { return atlasData?.legend || []; }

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

// ---- screen projection (cached per camera pose; used for ray broad-phase) ----

function poseKey(W, H) {
  const s = nv.scene, p = s.pan2Dxyzmm || [0, 0, 0, 0];
  return [s.renderAzimuth, s.renderElevation, s.volScaleMultiplier,
          p[0], p[1], p[2], p[3], W, H, loadedMeshKey, currentAtlasId, appliedGap].join(",");
}

function ensureProjection(W, H) {
  const key = poseKey(W, H);
  if (key === projCache.key && projCache.mvp) return;
  const mvp = nv.calculateMvpMatrix(0, [0, 0, W, H], nv.scene.renderAzimuth, nv.scene.renderElevation)[0];
  projCache.mvp = mvp;
  for (const h of activeHemis) {
    const mesh = meshFor(h);
    if (!mesh) { projCache[h] = null; continue; }
    const pts = mesh.pts, n = pts.length / 3;
    const out = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const x = pts[i * 3], y = pts[i * 3 + 1], z = pts[i * 3 + 2];
      const w = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
      const cx = mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12];
      const cy = mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13];
      out[i * 2] = 0.5 * (cx / w + 1) * W;
      out[i * 2 + 1] = 0.5 * (1 - cy / w) * H;
    }
    projCache[h] = out;
  }
  projCache.key = key;
}

// ---- ray–triangle picking ----

function invert4(m) {
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3],
        a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7],
        a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11],
        a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10,
        b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12,
        b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30,
        b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) return null;
  det = 1 / det;
  const o = new Float64Array(16);
  o[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  o[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  o[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  o[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  o[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  o[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  o[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  o[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  o[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  o[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  o[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  o[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  o[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  o[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  o[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  o[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return o;
}

function computeRay(px, py, W, H) {
  const inv = invert4(projCache.mvp);
  if (!inv) return null;
  const nx = 2 * px / W - 1, ny = 1 - 2 * py / H;
  const un = (z) => {
    const x = inv[0] * nx + inv[4] * ny + inv[8] * z + inv[12];
    const y = inv[1] * nx + inv[5] * ny + inv[9] * z + inv[13];
    const zz = inv[2] * nx + inv[6] * ny + inv[10] * z + inv[14];
    const w = inv[3] * nx + inv[7] * ny + inv[11] * z + inv[15];
    return [x / w, y / w, zz / w];
  };
  const a = un(-1), b = un(1);
  let dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
  const L = Math.hypot(dx, dy, dz) || 1;
  return { ox: a[0], oy: a[1], oz: a[2], dx: dx / L, dy: dy / L, dz: dz / L };
}

let _bu = 0, _bv = 0; // barycentric output of the last rayTri hit

// Two-sided Möller–Trumbore (no backface cull → robust to mesh winding; closest
// hit along the ray is the visible surface). Returns t>0 or -1.
function rayTri(r, pts, ia, ib, ic) {
  const ax = pts[ia * 3], ay = pts[ia * 3 + 1], az = pts[ia * 3 + 2];
  const e1x = pts[ib * 3] - ax, e1y = pts[ib * 3 + 1] - ay, e1z = pts[ib * 3 + 2] - az;
  const e2x = pts[ic * 3] - ax, e2y = pts[ic * 3 + 1] - ay, e2z = pts[ic * 3 + 2] - az;
  const hx = r.dy * e2z - r.dz * e2y, hy = r.dz * e2x - r.dx * e2z, hz = r.dx * e2y - r.dy * e2x;
  const det = e1x * hx + e1y * hy + e1z * hz;
  if (det > -1e-8 && det < 1e-8) return -1;
  const inv = 1 / det;
  const sx = r.ox - ax, sy = r.oy - ay, sz = r.oz - az;
  const u = (sx * hx + sy * hy + sz * hz) * inv;
  if (u < -1e-6 || u > 1 + 1e-6) return -1;
  const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
  const v = (r.dx * qx + r.dy * qy + r.dz * qz) * inv;
  if (v < -1e-6 || u + v > 1 + 1e-6) return -1;
  const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
  if (t <= 1e-5) return -1;
  _bu = u; _bv = v;
  return t;
}

function pickAtPixel(px, py, Wover, Hover) {
  if (!atlasData) return null;
  const canvas = nv.gl.canvas;
  const W = Wover || canvas.width || canvas.clientWidth;
  const H = Hover || canvas.height || canvas.clientHeight;
  if (!W || !H) return null;
  ensureProjection(W, H);
  const ray = computeRay(px, py, W, H);
  if (!ray) return null;

  let best = { t: Infinity, hemi: null, vi: -1 };
  for (const h of activeHemis) {
    if (!visibleHemis.has(h)) continue;
    const mesh = meshFor(h);
    const scr = projCache[h];
    if (!mesh || !scr) continue;
    const tris = mesh.tris;
    if (!tris) { return pickNearestVertex(px, py, W, H); } // fallback if no triangles
    const pts = mesh.pts;
    for (let f = 0; f < tris.length; f += 3) {
      const a = tris[f], b = tris[f + 1], c = tris[f + 2];
      // screen-space bounding-box reject (a triangle the ray hits must cover the cursor)
      const ax = scr[a * 2], bx = scr[b * 2], cx = scr[c * 2];
      let mn = ax < bx ? ax : bx; if (cx < mn) mn = cx; if (px < mn - 1) continue;
      let mx = ax > bx ? ax : bx; if (cx > mx) mx = cx; if (px > mx + 1) continue;
      const ay = scr[a * 2 + 1], by = scr[b * 2 + 1], cy = scr[c * 2 + 1];
      mn = ay < by ? ay : by; if (cy < mn) mn = cy; if (py < mn - 1) continue;
      mx = ay > by ? ay : by; if (cy > mx) mx = cy; if (py > mx + 1) continue;
      const t = rayTri(ray, pts, a, b, c);
      if (t > 0 && t < best.t) {
        const wa = 1 - _bu - _bv;
        let vi = a, wmax = wa;
        if (_bu > wmax) { wmax = _bu; vi = b; }
        if (_bv > wmax) { vi = c; }
        best = { t, hemi: h, vi };
      }
    }
  }
  if (best.vi < 0) return null;
  return regionFor(best.hemi, best.vi);
}

// Fallback: nearest projected vertex (used only if a mesh lacks triangle data).
function pickNearestVertex(px, py, W, H) {
  let best = { d: 81, hemi: null, vi: -1 };
  for (const h of activeHemis) {
    if (!visibleHemis.has(h)) continue;
    const scr = projCache[h]; if (!scr) continue;
    const n = scr.length / 2;
    for (let i = 0; i < n; i++) {
      const dx = scr[i * 2] - px, dy = scr[i * 2 + 1] - py, d = dx * dx + dy * dy;
      if (d < best.d) best = { d, hemi: h, vi: i };
    }
  }
  return best.vi < 0 ? null : regionFor(best.hemi, best.vi);
}

function regionFor(hemi, vi) {
  const li = labels[hemi][vi];
  if (li === 0) return null;
  const hd = atlasData.hemis[hemi];
  const key = hd.keys[li];
  const meta = (atlasData.regionMeta && atlasData.regionMeta[key]) || {};
  return { atlas: currentAtlasId, region: key, name: hd.names[li] || key,
           coord: meta.centroidMNI || null, hemi, _li: li, _hemi: hemi };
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
  let down = null, buttonDown = false;
  canvas.addEventListener("pointerdown", (ev) => { down = { x: ev.clientX, y: ev.clientY }; buttonDown = true; });
  canvas.addEventListener("pointerup", (ev) => {
    buttonDown = false;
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
      if (buttonDown) { onHoverCb(null); return; } // don't pick (reproject) while rotating
      const [px, py, cssX, cssY] = toBufferPixels(lastMove);
      const region = pickAtPixel(px, py);
      onHoverCb(region, cssX, cssY);
      canvas.style.cursor = region ? "pointer" : "default";
    });
  });
  canvas.addEventListener("pointerleave", () => { buttonDown = false; onHoverCb(null); });
}
