"""coord2region adapter: region -> related research, with an on-disk cache.

Kept behind a thin adapter so the rest of the app never imports coord2region
directly (it needs Python >= 3.10 and is only in the companion's venv). Degrades
gracefully: if coord2region or atlas data isn't present, lookups return
``{"available": False, ...}`` instead of raising.

The NeuroSynth/NeuroQuery database is large and is downloaded the first time it's
needed. To avoid hanging the HTTP request for minutes, that preparation runs in a
background thread; while it runs, lookups return ``status: "preparing"`` and the
front-end retries. Per-region results are cached in data/research_cache.json
(committed, so the cache syncs across computers via git just like notes).
"""

from __future__ import annotations

import json
import pickle
import threading
import time
from pathlib import Path
from typing import Optional

SEARCH_RADIUS_MM = 8.0
SOURCES = ["neurosynth", "neuroquery"]
STORE_MAX = 200  # cap stored per region (busy coordinates match hundreds); paged to the UI

# Background dataset state.
_state = "idle"          # idle | loading | ready | error
_dataset = None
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


# --- coord2region dataset preparation (background) --------------------------

def _coord2region_available() -> bool:
    try:
        import coord2region  # noqa: F401
        return True
    except Exception:
        return False


def _start_prepare(root: Path) -> None:
    global _state
    with _lock:
        if _state in ("loading", "ready"):
            return
        _state = "loading"

    def work():
        global _dataset, _state, _err
        try:
            import coord2region as c2r
            ddir = _cache_data_dir(root)
            pkl = Path(ddir) / "datasets.pkl"
            ds = None
            # Reloading the built NiMARE datasets from a pickle is far faster than
            # re-constructing them from the raw tables on every launch.
            if pkl.exists():
                try:
                    with open(pkl, "rb") as f:
                        ds = pickle.load(f)
                except Exception:
                    ds = None
            if ds is None:
                # fetch_datasets loads each source (downloading once if needed);
                # get_studies_for_coordinate dedups matched results per query.
                # (prepare_datasets' full cross-source merge is ~15 min — avoided.)
                ds = c2r.fetch_datasets(data_dir=ddir, sources=SOURCES)
                if not ds:
                    raise RuntimeError("no datasets fetched")
                try:
                    with open(pkl, "wb") as f:
                        pickle.dump(ds, f)
                except Exception:
                    pass
            with _lock:
                _dataset, _state = ds, "ready"
        except Exception as e:  # pragma: no cover
            with _lock:
                _err, _state = str(e), "error"

    threading.Thread(target=work, daemon=True, name="c2r-prepare").start()


def _query(coord):
    """Return (studies[:MAX_STUDIES], total_count) near an MNI coordinate."""
    import coord2region as c2r
    raw = c2r.get_studies_for_coordinate(_dataset, coord, radius=SEARCH_RADIUS_MM) or []
    studies = []
    for s in raw:
        sid = str(s.get("id", ""))
        pmid = sid.split("-")[0] if sid else ""
        studies.append({
            "title": s.get("title") or (f"Study {sid}" if sid else "(untitled)"),
            "pmid": pmid or None,
            "url": f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/" if pmid.isdigit() else None,
            "source": s.get("source"),
        })
    # Stable order: titled studies first, then alphabetical.
    studies.sort(key=lambda x: (x["title"].startswith("Study "), x["title"].lower()))
    return studies[:STORE_MAX], len(raw)


# --- public entry -----------------------------------------------------------

def _page(full: dict, offset: int, limit: int, cached: bool) -> dict:
    """Return one page of a stored full result (supports incremental loading)."""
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

    if not _coord2region_available():
        return {"available": False, "region_name": region_name, "coord": coord,
                "error": "coord2region not installed (run the companion's run.command to set up the venv)"}

    with _lock:
        state, err = _state, _err
    if state == "error":
        return {"available": False, "region_name": region_name, "coord": coord,
                "error": f"research database failed to prepare: {err}"}
    if state != "ready":
        _start_prepare(root)
        return {"available": False, "status": "preparing", "region_name": region_name, "coord": coord,
                "message": "Loading the research database (NeuroSynth/NeuroQuery) — up to a couple of minutes the first time this session. This panel fills in automatically…"}

    try:
        studies, total = _query(coord)
    except Exception as e:
        return {"available": False, "region_name": region_name, "coord": coord,
                "error": f"coord2region query failed: {e}"}

    full = {
        "atlas": atlas, "region": region, "region_name": region_name,
        "coord": coord, "radius_mm": SEARCH_RADIUS_MM,
        "studies": studies, "total": total, "generated": _now_ms(),
    }
    if key:
        cache[key] = full
        _save_cache(root, cache)
    return _page(full, offset, limit, cached=False)
