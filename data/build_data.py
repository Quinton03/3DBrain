#!/usr/bin/env python3
"""Prepare brain surfaces + atlas labels into web-ready assets.

Run once (the companion's run.command does this on first launch). Outputs go to
this data/ directory and are committed so a second computer doesn't re-download.

Emitted layout
--------------
data/surfaces/{lh,rh}.{pial,inflated,white}.gii.gz   FreeSurfer fsaverage meshes (NiiVue loads gz GIfTI)
data/surfaces/{lh,rh}.sulc.gii.gz                     curvature, for shaded depth
data/atlases/<id>/{lh,rh}.labels.bin                  uint16 per-vertex region index (our own picking)
data/atlases/<id>/index.json                          per-hemi {keys,names,colors} + regionMeta {centroid}
data/region_index.json                                atlas registry + region MNI centroids (research.py reads this)

Raw downloads are cached in data/_raw/ (gitignored).

Atlases are FreeSurfer .annot in fsaverage (163842 verts) space, from two sources:
* CBIG raw URLs (Schaefer), with authoritative MNI centroid CSVs.
* MNE datasets (Desikan-Killiany, Destrieux, Glasser); centroids computed with
  mne.vertex_to_mni.
All share the same fsaverage vertex ordering as the loaded surfaces.
"""

from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

DATA = Path(__file__).resolve().parent
RAW = DATA / "_raw"
SURF = DATA / "surfaces"
ATLAS_OUT = DATA / "atlases"
MNE_SUBJECTS = RAW / "mne_subjects"

FSAVERAGE = "fsaverage"
CBIG_RAW = ("https://raw.githubusercontent.com/ThomasYeoLab/CBIG/master/"
            "stable_projects/brain_parcellation/Schaefer2018_LocalGlobal/Parcellations")

MEDIAL_NAMES = {"unknown", "medial_wall", "???", "background+freesurfer_defined_medial_wall", "background"}


# --- atlas specifications ---------------------------------------------------

def _schaefer_spec(n: int, net: int) -> dict:
    base = f"{CBIG_RAW}/FreeSurfer5.3/fsaverage/label"
    return {
        "id": f"schaefer{n}x{net}", "label": f"Schaefer {n} ({net} networks)",
        "family": "Schaefer", "variant": f"{n} parcels · {net} networks", "kind": "fs_annot",
        "annot": {h: f"{base}/{h}.Schaefer2018_{n}Parcels_{net}Networks_order.annot" for h in ("lh", "rh")},
        "centroids_csv": f"{CBIG_RAW}/MNI/Centroid_coordinates/"
                         f"Schaefer2018_{n}Parcels_{net}Networks_order_FSLMNI152_1mm.Centroid_RAS.csv",
        "strip_prefix": f"{net}Networks_",
    }

SCHAEFER_N = [100, 200, 400, 600, 800, 1000]
SCHAEFER_NET = [7, 17]

ATLAS_SPECS = [_schaefer_spec(n, net) for net in SCHAEFER_NET for n in SCHAEFER_N] + [
    {"id": "dk", "label": "Desikan-Killiany", "family": "Desikan-Killiany",
     "variant": "gyral (~34/hemi)", "kind": "mne_annot", "annot_name": "aparc", "strip_prefix": ""},
    {"id": "destrieux", "label": "Destrieux", "family": "Destrieux",
     "variant": "gyri + sulci (~74/hemi)", "kind": "mne_annot", "annot_name": "aparc.a2009s", "strip_prefix": ""},
    {"id": "glasser", "label": "Glasser HCP-MMP1", "family": "Glasser HCP-MMP1",
     "variant": "360 multimodal areas", "kind": "mne_annot", "annot_name": "HCPMMP1",
     "strip_prefix": "", "needs_glasser": True},
    {"id": "subcortex_ho", "label": "Subcortex (Harvard-Oxford)", "family": "Subcortex",
     "variant": "Harvard-Oxford", "kind": "subcortical", "source": "harvard_oxford"},
]

# Distinct colors for subcortical structures.
SUBCORTEX_PALETTE = [
    [231, 76, 60], [52, 152, 219], [46, 204, 113], [241, 196, 15], [155, 89, 182],
    [26, 188, 156], [230, 126, 34], [149, 165, 166], [233, 30, 99], [0, 188, 212],
    [139, 195, 74], [255, 152, 0], [121, 85, 72], [63, 81, 181],
]
SUBCORTEX_SKIP = ("white matter", "cerebral cortex", "ventricle", "background")


# --- utilities --------------------------------------------------------------

def log(*a): print("[build_data]", *a, flush=True)


def download(url: str, dest: Path) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.stat().st_size > 0:
        return dest
    import requests
    log("download", url)
    r = requests.get(url, timeout=180)
    r.raise_for_status()
    dest.write_bytes(r.content)
    return dest


def prettify(name: str, strip_prefix: str = "") -> str:
    if strip_prefix and name.startswith(strip_prefix):
        name = name[len(strip_prefix):]
    if name.endswith("_ROI"):
        name = name[:-4]
    return name.replace("_", " ").strip()


def _read_annot(path: Path):
    import nibabel.freesurfer.io as fsio
    labels, ctab, names = fsio.read_annot(str(path))
    names = [n.decode() if isinstance(n, bytes) else str(n) for n in names]
    return labels, ctab, names


def _write_labels_bin(labels, dest: Path) -> int:
    import numpy as np
    dest.parent.mkdir(parents=True, exist_ok=True)
    arr = np.where(np.asarray(labels) < 0, 0, np.asarray(labels)).astype("<u2")
    dest.write_bytes(arr.tobytes())
    return int(arr.shape[0])


# --- surfaces ---------------------------------------------------------------

def build_surfaces():
    from nilearn import datasets
    SURF.mkdir(parents=True, exist_ok=True)
    log("fetching fsaverage surfaces via nilearn…")
    fs = datasets.fetch_surf_fsaverage(mesh=FSAVERAGE)
    pairs = {("lh", "pial"): "pial_left", ("rh", "pial"): "pial_right",
             ("lh", "inflated"): "infl_left", ("rh", "inflated"): "infl_right",
             ("lh", "white"): "white_left", ("rh", "white"): "white_right",
             ("lh", "sulc"): "sulc_left", ("rh", "sulc"): "sulc_right"}
    for (hemi, kind), key in pairs.items():
        src = fs.get(key)
        if src:
            shutil.copyfile(src, SURF / f"{hemi}.{kind}.gii.gz")  # nilearn giftis are gzipped
    log("surfaces ->", SURF)


# --- shared emit ------------------------------------------------------------

def compute_legend(index: dict) -> list:
    """Color legend for an atlas, computed from its own index.json data.
    Schaefer -> one entry per Yeo network (representative color). Others ->
    one entry per region (deduped by display name)."""
    hemis = index.get("hemis", {})
    if index.get("family") == "Schaefer":
        seen, order = {}, []
        for hd in hemis.values():
            keys, colors = hd["keys"], hd["colors"]
            for i in range(1, len(keys)):
                raw = keys[i].split("/", 1)[-1]              # "<hemi>/<rawname>" -> rawname
                parts = raw.split("_")
                net = parts[2] if len(parts) > 2 else raw    # e.g. 7Networks_LH_Vis_1 -> Vis
                if net not in seen:
                    seen[net] = colors[i]; order.append(net)
        return [{"label": n, "color": seen[n]} for n in order]
    seen = {}
    for hd in hemis.values():
        names, colors = hd["names"], hd["colors"]
        for i in range(1, len(names)):
            if names[i] not in seen:
                seen[names[i]] = colors[i]
    return [{"label": k, "color": seen[k]} for k in sorted(seen)]


def _emit_atlas(spec: dict, per_hemi: dict) -> dict:
    """per_hemi[hemi] = {labels, ctab, names, centroids:{localIndex:[x,y,z]|None}}.
    Region keys are hemisphere-qualified ("<hemi>/<rawname>") so names that repeat
    across hemispheres (e.g. Desikan-Killiany) stay distinct."""
    aid = spec["id"]
    out_dir = ATLAS_OUT / aid
    out_dir.mkdir(parents=True, exist_ok=True)
    strip = spec.get("strip_prefix", "")

    index = {"id": aid, "label": spec["label"], "kind": "cortical",
             "family": spec.get("family", spec["label"]), "variant": spec.get("variant", spec["label"]),
             "hemis": {}, "vertexCounts": {}, "regionMeta": {}}
    regions_for_research = {}

    for hemi, d in per_hemi.items():
        nverts = _write_labels_bin(d["labels"], out_dir / f"{hemi}.labels.bin")
        index["vertexCounts"][hemi] = nverts
        ctab, names = d["ctab"], d["names"]
        keys, pretty, colors = [], [], []
        for i, raw in enumerate(names):
            key = f"{hemi}/{raw}"
            keys.append(key)
            pretty.append(prettify(raw, strip))
            colors.append([int(ctab[i][0]), int(ctab[i][1]), int(ctab[i][2])])
            if i == 0 or raw.lower() in MEDIAL_NAMES:
                continue
            meta = {"name": prettify(raw, strip), "centroidMNI": d["centroids"].get(i), "hemi": hemi}
            index["regionMeta"][key] = meta
            regions_for_research[key] = meta
        index["hemis"][hemi] = {"keys": keys, "names": pretty, "colors": colors}

    index["legend"] = compute_legend(index)
    (out_dir / "index.json").write_text(json.dumps(index))
    log(f"atlas {aid}: {len(regions_for_research)} regions -> {out_dir}")
    return {"meta": {"id": aid, "label": spec["label"], "kind": "cortical",
                     "family": index["family"], "variant": index["variant"]},
            "regions": regions_for_research}


# --- CBIG/Schaefer atlases (centroids from CSV) -----------------------------

def _load_centroids_csv(path: Path) -> dict:
    import pandas as pd
    df = pd.read_csv(path)
    cols = {c.lower(): c for c in df.columns}
    name_col = cols.get("roi name") or cols.get("roiname") or list(df.columns)[1]
    r, a, s = cols.get("r"), cols.get("a"), cols.get("s")
    return {str(row[name_col]): [float(row[r]), float(row[a]), float(row[s])] for _, row in df.iterrows()}


def build_fs_annot_atlas(spec: dict) -> dict:
    aid = spec["id"]
    by_name = {}
    if spec.get("centroids_csv"):
        try:
            by_name = _load_centroids_csv(download(spec["centroids_csv"], RAW / f"{aid}.centroids.csv"))
        except Exception as e:
            log(f"  WARN: centroid CSV failed for {aid}: {e}")

    per_hemi = {}
    for hemi in ("lh", "rh"):
        annot = download(spec["annot"][hemi], RAW / f"{aid}.{hemi}.annot")
        labels, ctab, names = _read_annot(annot)
        centroids = {i: by_name.get(raw) for i, raw in enumerate(names)}
        per_hemi[hemi] = {"labels": labels, "ctab": ctab, "names": names, "centroids": centroids}
    return _emit_atlas(spec, per_hemi)


# --- MNE atlases (DK / Destrieux / Glasser; centroids via vertex_to_mni) ----

_mne_ready = {"fsaverage": False, "glasser": False}


def _ensure_mne(needs_glasser: bool):
    import mne
    MNE_SUBJECTS.mkdir(parents=True, exist_ok=True)
    sd = str(MNE_SUBJECTS)
    if not _mne_ready["fsaverage"]:
        log("fetching fsaverage subject via MNE…")
        mne.datasets.fetch_fsaverage(subjects_dir=sd, verbose="ERROR")
        _mne_ready["fsaverage"] = True
    if needs_glasser and not _mne_ready["glasser"]:
        log("fetching Glasser HCP-MMP1 parcellation via MNE…")
        mne.datasets.fetch_hcp_mmp_parcellation(subjects_dir=sd, accept=True, verbose="ERROR")
        _mne_ready["glasser"] = True
    return sd


def build_mne_atlas(spec: dict) -> dict:
    import numpy as np
    import mne
    sd = _ensure_mne(spec.get("needs_glasser", False))
    fs_label = Path(sd) / "fsaverage" / "label"
    per_hemi = {}
    for hi, hemi in enumerate(("lh", "rh")):
        annot = fs_label / f"{hemi}.{spec['annot_name']}.annot"
        labels, ctab, names = _read_annot(annot)
        labels = np.asarray(labels)
        nverts = labels.shape[0]
        # MNI coordinate for every vertex, then average per parcel.
        mni = mne.vertex_to_mni(np.arange(nverts), hi, "fsaverage", subjects_dir=sd, verbose="ERROR")
        centroids = {}
        for i in range(len(names)):
            sel = labels == i
            if sel.any():
                centroids[i] = [round(float(v), 1) for v in mni[sel].mean(axis=0)]
        per_hemi[hemi] = {"labels": labels, "ctab": ctab, "names": names, "centroids": centroids}
    return _emit_atlas(spec, per_hemi)


# --- subcortex (volume -> meshes via marching cubes) ------------------------

def _write_gifti_mesh(verts, faces, path: Path):
    import numpy as np
    import nibabel as nib
    from nibabel.gifti import GiftiImage, GiftiDataArray
    gii = GiftiImage()
    gii.add_gifti_data_array(GiftiDataArray(np.asarray(verts, dtype=np.float32), intent="NIFTI_INTENT_POINTSET"))
    gii.add_gifti_data_array(GiftiDataArray(np.asarray(faces, dtype=np.int32), intent="NIFTI_INTENT_TRIANGLE"))
    nib.save(gii, str(path))


def build_subcortex_ho(spec: dict) -> dict:
    """Harvard-Oxford subcortical structures -> per-hemi clickable meshes (MNI mm)."""
    import numpy as np
    import nibabel as nib
    from nilearn import datasets
    from skimage import measure
    from scipy import ndimage

    aid = spec["id"]
    out_dir = ATLAS_OUT / aid
    out_dir.mkdir(parents=True, exist_ok=True)

    ho = datasets.fetch_atlas_harvard_oxford("sub-maxprob-thr25-1mm")
    img = ho.maps if not isinstance(ho.maps, str) else nib.load(ho.maps)
    if isinstance(img, str):
        img = nib.load(img)
    data = np.asarray(img.dataobj).astype(int)
    affine = img.affine
    names_all = list(ho.labels)

    index = {"id": aid, "label": spec["label"], "kind": "subcortical",
             "family": spec["family"], "variant": spec["variant"],
             "hemis": {}, "vertexCounts": {}, "regionMeta": {}}
    regions = {}
    acc = {h: {"V": [], "F": [], "L": [], "names": ["Unknown"], "colors": [[60, 60, 60]],
               "voff": 0, "li": 0} for h in ("lh", "rh")}
    color_i = 0

    for idx_label, name in enumerate(names_all):
        if idx_label == 0:
            continue
        low = name.lower()
        if any(s in low for s in SUBCORTEX_SKIP):
            continue
        mask = data == idx_label
        if int(mask.sum()) < 40:
            continue
        hemi = "rh" if low.startswith("right") else "lh"
        vol = ndimage.gaussian_filter(mask.astype(float), sigma=1.0)  # round off voxel steps
        try:
            verts, faces, _, _ = measure.marching_cubes(vol, level=0.5)
        except (ValueError, RuntimeError):
            continue
        verts_mni = nib.affines.apply_affine(affine, verts)
        a = acc[hemi]
        a["li"] += 1
        li = a["li"]
        a["names"].append(name)
        a["colors"].append(SUBCORTEX_PALETTE[color_i % len(SUBCORTEX_PALETTE)]); color_i += 1
        a["V"].append(verts_mni)
        a["F"].append(faces + a["voff"])
        a["L"].append(np.full(len(verts), li, dtype=np.uint16))
        a["voff"] += len(verts)
        com_mni = nib.affines.apply_affine(affine, np.array(ndimage.center_of_mass(mask)))
        meta = {"name": name, "centroidMNI": [round(float(v), 1) for v in com_mni], "hemi": hemi}
        key = f"{hemi}/{name}"
        index["regionMeta"][key] = meta
        regions[key] = meta

    for hemi, a in acc.items():
        if not a["V"]:
            continue
        V = np.vstack(a["V"]); F = np.vstack(a["F"]); L = np.concatenate(a["L"])
        _write_gifti_mesh(V, F, out_dir / f"{hemi}.mesh.gii")
        (out_dir / f"{hemi}.labels.bin").write_bytes(L.astype("<u2").tobytes())
        index["vertexCounts"][hemi] = int(len(V))
        index["hemis"][hemi] = {
            "keys": [f"{hemi}/{n}" if i else f"{hemi}/__unknown__" for i, n in enumerate(a["names"])],
            "names": a["names"],
            "colors": a["colors"],
        }

    index["legend"] = compute_legend(index)
    (out_dir / "index.json").write_text(json.dumps(index))
    log(f"atlas {aid}: {len(regions)} structures -> {out_dir}")
    return {"meta": {"id": aid, "label": spec["label"], "kind": "subcortical",
                     "family": spec["family"], "variant": spec["variant"]},
            "regions": regions}


# --- orchestration ----------------------------------------------------------

def build(only: list | None = None):
    RAW.mkdir(parents=True, exist_ok=True)
    build_surfaces()

    atlases_meta, regions_index = [], {}
    for spec in ATLAS_SPECS:
        if only and spec["id"] not in only and spec.get("family") not in only:
            continue
        try:
            if spec["kind"] == "fs_annot":
                res = build_fs_annot_atlas(spec)
            elif spec["kind"] == "mne_annot":
                res = build_mne_atlas(spec)
            elif spec["kind"] == "subcortical":
                res = build_subcortex_ho(spec)
            else:
                log("skip unknown kind", spec["kind"]); continue
        except Exception as e:
            log(f"  WARN: atlas {spec['id']} failed: {e}")
            continue
        atlases_meta.append(res["meta"])
        regions_index[res["meta"]["id"]] = res["regions"]

    # Merge with any previously-built atlases so a partial run doesn't drop others.
    idx_path = DATA / "region_index.json"
    prev = {}
    if idx_path.exists():
        try: prev = json.loads(idx_path.read_text())
        except json.JSONDecodeError: prev = {}
    prev_regions = prev.get("regions", {})
    prev_meta = {m["id"]: m for m in prev.get("atlases", [])}
    for m in atlases_meta: prev_meta[m["id"]] = m
    prev_regions.update(regions_index)
    # Keep atlas order stable: spec order first, then any extras.
    order = [s["id"] for s in ATLAS_SPECS]
    merged_meta = [prev_meta[i] for i in order if i in prev_meta]

    (idx_path).write_text(json.dumps({
        "surfaces": {"space": FSAVERAGE},
        "atlases": merged_meta,
        "regions": prev_regions,
    }, indent=2))
    log(f"wrote region_index.json with {len(merged_meta)} atlas(es)")
    log("DONE")


def backfill_legends():
    """Add/refresh the color legend in every existing atlas index.json (no rebuild)."""
    for f in sorted(ATLAS_OUT.glob("*/index.json")):
        idx = json.loads(f.read_text())
        idx["legend"] = compute_legend(idx)
        f.write_text(json.dumps(idx))
        log(f"legend {idx.get('id')}: {len(idx['legend'])} entries")


if __name__ == "__main__":
    args = sys.argv[1:]
    if args == ["--legends"]:
        backfill_legends()
        sys.exit(0)
    only = args or None  # e.g. `build_data.py glasser` or `build_data.py Destrieux`
    try:
        build(only=only)
    except Exception as e:
        log("BUILD FAILED:", e)
        import traceback; traceback.print_exc()
        sys.exit(1)
