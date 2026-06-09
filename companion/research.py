"""Region -> related research (NeuroSynth + NeuroQuery), fast.

For "which studies report a coordinate near here?" we only need each study's
*coordinates* and *title*. Constructing full NiMARE ``Dataset`` objects for that
takes minutes per launch (and loads TF-IDF features we never use), so instead we
read the raw NeuroSynth/NeuroQuery coordinate + metadata tables once into a
scipy KD-tree: it loads in ~1s and answers a query in ~1ms. The tables are the
same ones coord2region / NiMARE download.

Per-region results are cached in data/research_cache.json (committed, so the
cache syncs across computers via git like notes). Results are paged to the UI.
"""

from __future__ import annotations

import glob
import json
import threading
import time
from pathlib import Path
from typing import Optional

SEARCH_RADIUS_MM = 8.0
STORE_MAX = 200  # cap stored per region; the UI pages through these

# Background index state.
_state = "idle"   # idle | loading | ready | error
_index = None     # {"tree": cKDTree, "ids": np.int64[N], "titles": {pmid: {...}}}
_err: Optional[str] = None
_lock = threading.Lock()


def _now_ms() -> int:
    return int(time.time() * 1000)


# --- paths ------------------------------------------------------------------

def _index_path(root: Path) -> Path: return root / "data" / "region_index.json"
def _cache_path(root: Path) -> Path: return root / "data" / "research_cache.json"


def _cache_data_dir(root: Path) -> str:
    d = root / "data" / "_cache" / "coord2region"
    d.mkdir(parents=True, exist_ok=True)
    return str(d)


# --- region / cache helpers -------------------------------------------------

def _load_json(p: Path) -> dict:
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text())
    except json.JSONDecodeError:
        return {}


def _region_centroid(root: Path, atlas: str, region: str):
    regions = (_load_json(_index_path(root)).get("regions") or {}).get(atlas) or {}
    entry = regions.get(region)
    if not entry:
        return None, None
    return entry.get("centroidMNI"), entry.get("name", region)


def _save_cache(root: Path, cache: dict) -> None:
    p = _cache_path(root)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(cache, indent=2) + "\n")
    import os
    os.replace(tmp, p)


def _cache_key(atlas: str, region: str, coord) -> str:
    if atlas and region:
        return f"{atlas}/{region}"
    if coord:
        return "coord:" + ",".join(f"{v:.1f}" for v in coord)
    return ""


# --- index build ------------------------------------------------------------

def _backend_available() -> bool:
    try:
        import numpy, pandas, scipy.spatial  # noqa: F401
        return True
    except Exception:
        return False


def _ensure_raw(ddir: str) -> None:
    """Ensure the NeuroSynth + NeuroQuery tables exist; download if missing."""
    have_ns = glob.glob(f"{ddir}/neurosynth/*coordinates*.tsv.gz")
    have_nq = glob.glob(f"{ddir}/neuroquery/*coordinates*.tsv.gz")
    if have_ns and have_nq:
        return
    from nimare.extract import fetch_neurosynth, fetch_neuroquery
    if not have_ns:
        fetch_neurosynth(data_dir=ddir, version="7", overwrite=False, source="abstract", vocab="terms")
    if not have_nq:
        fetch_neuroquery(data_dir=ddir, version="1", overwrite=False,
                         source="combined", vocab="neuroquery6308", type="tfidf")


def _build_index(ddir: str) -> dict:
    import numpy as np
    import pandas as pd
    from scipy.spatial import cKDTree

    _ensure_raw(ddir)
    coords, ids = [], []
    for src in ("neurosynth", "neuroquery"):
        cf = glob.glob(f"{ddir}/{src}/*coordinates*.tsv.gz")
        if not cf:
            continue
        df = pd.read_csv(cf[0], sep="\t", usecols=["id", "x", "y", "z"])
        coords.append(df[["x", "y", "z"]].to_numpy("float32"))
        ids.append(df["id"].to_numpy("int64"))
    if not coords:
        raise RuntimeError("no coordinate tables found")
    coords = np.vstack(coords)
    ids = np.concatenate(ids)

    titles: dict[int, dict] = {}
    for src in ("neurosynth", "neuroquery"):
        mf = glob.glob(f"{ddir}/{src}/*metadata*.tsv.gz")
        if not mf:
            continue
        m = pd.read_csv(mf[0], sep="\t")
        has_year = "year" in m.columns
        years = m["year"] if has_year else [None] * len(m)
        for pmid, title, yr in zip(m["id"], m["title"], years):
            pmid = int(pmid)
            if pmid in titles:  # prefer the first (NeuroSynth has richer metadata)
                continue
            year = None
            if has_year and yr == yr:  # not NaN
                try:
                    year = int(yr)
                except (ValueError, TypeError):
                    year = None
            titles[pmid] = {"title": title if isinstance(title, str) else None,
                            "year": year, "source": src}

    return {"tree": cKDTree(coords), "ids": ids, "titles": titles}


def _start_prepare(root: Path) -> None:
    global _state
    with _lock:
        if _state in ("loading", "ready"):
            return
        _state = "loading"

    def work():
        global _index, _state, _err
        try:
            idx = _build_index(_cache_data_dir(root))
            with _lock:
                _index, _state = idx, "ready"
        except Exception as e:  # pragma: no cover
            with _lock:
                _err, _state = str(e), "error"

    threading.Thread(target=work, daemon=True, name="research-index").start()


def _query(coord) -> tuple:
    """(studies[:STORE_MAX], total) reporting a coordinate within SEARCH_RADIUS_MM."""
    import numpy as np
    tree, ids, titles = _index["tree"], _index["ids"], _index["titles"]
    rows = tree.query_ball_point(list(coord), r=SEARCH_RADIUS_MM)
    if not rows:
        return [], 0
    studies = []
    for pmid in np.unique(ids[rows]).tolist():
        info = titles.get(pmid, {})
        title = info.get("title")
        if not isinstance(title, str) or not title.strip():
            title = f"Study {pmid}"
        studies.append({
            "title": title, "pmid": str(pmid),
            "url": f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/",
            "source": info.get("source"), "year": info.get("year"),
        })
    total = len(studies)
    studies.sort(key=lambda s: (s["title"].startswith("Study "), s["title"].lower()))
    return studies[:STORE_MAX], total


# --- paging + public entry --------------------------------------------------

def _page(full: dict, offset: int, limit: int, cached: bool) -> dict:
    all_studies = full.get("studies", [])
    return {
        "available": True,
        "atlas": full.get("atlas", ""), "region": full.get("region", ""),
        "region_name": full.get("region_name"), "coord": full.get("coord"),
        "radius_mm": full.get("radius_mm", SEARCH_RADIUS_MM),
        "studies": all_studies[offset:offset + limit],
        "offset": offset, "limit": limit,
        "stored": len(all_studies),
        "total": full.get("total", len(all_studies)),
        "has_more": offset + limit < len(all_studies),
        "generated": full.get("generated"),
        "cached": cached,
    }


def lookup(root: Path, atlas: str = "", region: str = "", coord: Optional[list] = None,
           offset: int = 0, limit: int = 12) -> dict:
    root = Path(root)
    region_name = region
    offset = max(0, int(offset)); limit = max(1, int(limit))

    if coord is None:
        coord, region_name = _region_centroid(root, atlas, region)
        if coord is None:
            return {"available": False, "error": "unknown region or atlas data not built yet",
                    "atlas": atlas, "region": region}

    key = _cache_key(atlas, region, coord)
    cache = _load_json(_cache_path(root))
    if key and key in cache and isinstance(cache[key].get("studies"), list):
        return _page(cache[key], offset, limit, cached=True)

    if not _backend_available():
        return {"available": False, "region_name": region_name, "coord": coord,
                "error": "research backend not installed (run the companion's run.command to set up the venv)"}

    with _lock:
        state, err = _state, _err
    if state != "ready":
        _start_prepare(root)
        # The index usually builds in ~1s (tables already downloaded); wait briefly
        # so the first lookup returns results immediately instead of "preparing".
        for _ in range(30):
            time.sleep(0.1)
            with _lock:
                state, err = _state, _err
            if state in ("ready", "error"):
                break
    if state == "error":
        return {"available": False, "region_name": region_name, "coord": coord,
                "error": f"research index failed to build: {err}"}
    if state != "ready":
        return {"available": False, "status": "preparing", "region_name": region_name, "coord": coord,
                "message": "Preparing the research index — a few seconds (longer if downloading the database for the first time). This panel fills in automatically…"}

    try:
        studies, total = _query(coord)
    except Exception as e:
        return {"available": False, "region_name": region_name, "coord": coord,
                "error": f"research query failed: {e}"}

    full = {
        "atlas": atlas, "region": region, "region_name": region_name,
        "coord": coord, "radius_mm": SEARCH_RADIUS_MM,
        "studies": studies, "total": total, "generated": _now_ms(),
    }
    if key:
        cache[key] = full
        _save_cache(root, cache)
    return _page(full, offset, limit, cached=False)
