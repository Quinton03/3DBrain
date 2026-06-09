# 🧠 3D Brain Atlas

An interactive, decomposable 3D brain you can explore in the browser:

- **Click any region** of the cortex (or, later, subcortex) to identify it.
- **Toggle popular atlases and subtypes** — Schaefer (100–1000 parcels × 7/17 networks),
  Yeo networks, Desikan-Killiany, Destrieux, Glasser HCP-MMP1, and subcortical atlases.
- **Pull related research** for the selected region via
  [`coord2region`](https://github.com/BabaSanfour/Coord2Region) (NeuroSynth / NeuroQuery).
- **Add notes** to any region or to the map as a whole.
- **Sync your notes across computers** through GitHub — automatically and manually.

## How it works

A browser tab can't run Python or perform git operations, and the rendering library
([`coord2region`](https://github.com/BabaSanfour/Coord2Region)) and the original
inspiration ([`brainrender`](https://github.com/brainglobe/brainrender)) are Python-only.
So this project has two parts:

1. **`web/`** — a static app rendered with [NiiVue](https://github.com/niivue/niivue)
   (a WebGL brain viewer, loaded from a CDN). This is the in-browser stand-in for
   `brainrender`.
2. **`companion/`** — a tiny local Python server you start on each computer. It serves
   the app, runs `coord2region` for research, and does **real git** (using your existing
   GitHub credentials) so your notes sync. It binds to `127.0.0.1` only — nothing is
   exposed to your network.

Atlas surfaces and labels are prepared once by **`data/build_data.py`** into small files
the browser loads directly.

## Requirements

- **macOS** (the launcher is `run.command`; the server itself is cross-platform).
- **Python ≥ 3.10** (`coord2region` requires it). Check with `python3.12 --version`.
  Install if needed: `brew install python@3.12`.
- **git**, and a (private) GitHub repository you can push to.

## First-time setup — Computer 1

```bash
# 1. Put this folder somewhere, then make it a git repo and push it to GitHub:
cd "3D Brain"
git init -b main
git add .
git commit -m "initial 3D Brain app"
git remote add origin git@github.com:<you>/<your-brain-repo>.git
git push -u origin main

# 2. Launch the companion (double-click run.command in Finder, or):
cd companion
./run.command
```

The first launch creates a Python virtualenv in `.venv/`, installs dependencies, and (on
first run) **builds the atlas data — this downloads several GB and can take a while**.
When it's done, your browser opens to <http://127.0.0.1:8787>.

## Setup — Computer 2

```bash
git clone git@github.com:<you>/<your-brain-repo>.git "3D Brain"
cd "3D Brain/companion"
./run.command
```

The processed atlas data is committed to the repo, so Computer 2 doesn't re-download it.
Your notes are already there from Computer 1, and stay in sync from now on.

## How sync works

Your notes live in **`notes/notes.json`** (committed to the repo). The companion:

- **On load:** checks the remote and **auto-pulls** if you're behind.
- **Every 10 minutes:** if notes changed, **auto-commits and pushes**; also pulls anything new.
- **Manual buttons:** **Pull**, **Push**, and **Sync now** in the top bar.

Notes are merged at the **field level** (union by note id, newest edit wins; deletes are
tombstones), so editing notes on both computers never loses a note — no git merge
conflicts to resolve by hand. Auto-commit is scoped to `notes/`, so the background loop
never commits half-finished code changes.

> Set a different autosync interval with `BRAIN_SYNC_INTERVAL=<seconds>`, or a different
> port with `BRAIN_PORT=<n>`, before launching.

## Using the app

- **Identify a region:** hover for a quick label, click to select it (the parcel
  highlights). The Region tab shows its name, atlas, and MNI centroid.
- **Switch atlases:** the **Atlas** dropdown picks a family (Schaefer, Desikan-Killiany,
  Destrieux, Glasser HCP-MMP1, Subcortex); **Subtype** picks the variant
  (e.g. *400 parcels · 7 networks*). **Surface** swaps inflated/pial/white (cortex only).
- **Subcortex:** choosing the Subcortex family shows the deep-gray structures
  (thalamus, caudate, putamen, pallidum, hippocampus, amygdala, accumbens, brainstem),
  each clickable.
- **Search:** the box in the Region tab finds any region in the current atlas by name.
- **Research:** the Research tab pulls related NeuroSynth/NeuroQuery studies for the
  selected region, shown in pages ("Load more"). The database is downloaded once
  (~hundreds of MB, the first time ever), then loaded into a fast coordinate index
  (~1 second per launch); queries are instant and results are cached (the cache syncs
  across computers too).
- **Notes:** add per-region and whole-map notes; **Export notes** downloads them as Markdown.

## Project layout

```
companion/   server.py, gitsync.py, research.py, run.command, requirements.txt
data/        build_data.py + generated atlas/surface assets, region_index.json
web/         index.html, app.js, atlases.js, picking.js, notes.js, sync.js, research.js
notes/       notes.json  (your synced notes)
```

## Notes on data & licenses

- Cortical surfaces are FreeSurfer `fsaverage`. Atlas labels come from the published
  releases (Schaefer/Yeo via CBIG, Destrieux/Desikan-Killiany from FreeSurfer, Glasser
  HCP-MMP1, Tian/Harvard-Oxford for subcortex).
- The **Glasser HCP-MMP1** atlas carries WU-Minn HCP terms — it's fetched at build time
  and intended for personal use; keep your repo **private**.

## Troubleshooting

- **Top bar says "companion offline":** the Python server isn't running. Start it with
  `companion/run.command`.
- **"no GitHub remote":** add one with `git remote add origin <url>` from the repo root.
- **Sync says it can't pull (conflict outside notes/):** you have a code conflict; resolve
  it with normal git. Notes themselves never block on conflicts.
- **Need Python 3.10+:** `brew install python@3.12`, then re-run `run.command`.
