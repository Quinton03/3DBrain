#!/usr/bin/env python3
"""Local companion server for the 3D Brain app.

Runs on each computer (bound to 127.0.0.1 only) and does the things a browser
cannot: serve the static app, perform real git sync of your notes, and run
coord2region for per-region research.

Endpoints
---------
GET  /                      -> web/index.html
GET  /<path>                -> static file from web/
GET  /data/<path>           -> static file from data/  (meshes, atlas labels)
GET  /api/config            -> server + dataset info
GET  /api/notes             -> the notes store (notes/notes.json)
POST /api/notes             -> overwrite the notes store (body = full object)
GET  /api/git/status        -> git ahead/behind/dirty/branch/last-commit
POST /api/git/push          -> commit notes + push (pull+retry if rejected)
POST /api/git/pull          -> fetch + field-merge notes if behind
POST /api/sync/now          -> full reconcile (commit, pull, push)
GET  /api/sync/check        -> on-load: pull if behind, return status
GET  /api/research?atlas&region   -> studies/labels for a region (coord2region)
GET  /api/research/coord?x&y&z    -> studies/labels for an MNI coordinate

Everything here is Python stdlib except research.py (which lazily imports
coord2region only when a research endpoint is actually hit).
"""

from __future__ import annotations

import json
import mimetypes
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

from gitsync import GitSync, EMPTY_NOTES

# --- configuration ----------------------------------------------------------

ROOT = Path(__file__).resolve().parent.parent       # the "3D Brain" repo root
WEB_DIR = ROOT / "web"
DATA_DIR = ROOT / "data"
NOTES_FILE = ROOT / "notes" / "notes.json"

HOST = "127.0.0.1"
PORT = int(os.environ.get("BRAIN_PORT", "8787"))
AUTOSYNC_INTERVAL = int(os.environ.get("BRAIN_SYNC_INTERVAL", "600"))  # seconds
OPEN_BROWSER = os.environ.get("BRAIN_NO_BROWSER") != "1"

mimetypes.add_type("application/json", ".json")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("model/mz3", ".mz3")
mimetypes.add_type("model/gii", ".gii")

git = GitSync(ROOT)

# Shared, mutable bit of state: when did the autosync loop last run successfully.
_state = {"last_sync": None, "last_sync_result": None}
_notes_lock = threading.Lock()


# --- notes store helpers -----------------------------------------------------

def load_notes() -> dict:
    if not NOTES_FILE.exists():
        return dict(EMPTY_NOTES)
    try:
        return json.loads(NOTES_FILE.read_text() or "{}") or dict(EMPTY_NOTES)
    except json.JSONDecodeError:
        return dict(EMPTY_NOTES)


def save_notes(obj: dict) -> None:
    NOTES_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = NOTES_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(obj, indent=2) + "\n")
    os.replace(tmp, NOTES_FILE)  # atomic on POSIX


def valid_notes(obj) -> bool:
    return isinstance(obj, dict) and isinstance(obj.get("regions", {}), dict)


# --- dataset info ------------------------------------------------------------

def dataset_info() -> dict:
    idx = DATA_DIR / "region_index.json"
    atlases = []
    if idx.exists():
        try:
            data = json.loads(idx.read_text())
            atlases = data.get("atlases", []) if isinstance(data, dict) else []
        except json.JSONDecodeError:
            pass
    return {"has_data": idx.exists(), "atlases": atlases}


# --- HTTP handler ------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = "BrainCompanion/0.1"

    def log_message(self, fmt, *args):  # quieter logging
        if os.environ.get("BRAIN_VERBOSE"):
            super().log_message(fmt, *args)

    # -- response helpers --
    def _send_json(self, obj, status=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0:
            return None
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            return None

    def _send_file(self, path: Path):
        if not path.is_file():
            self._send_json({"error": "not found", "path": str(path)}, 404)
            return
        ctype, _ = mimetypes.guess_type(str(path))
        ctype = ctype or "application/octet-stream"
        data = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        # Cache big immutable data assets; never cache app code during dev.
        if str(path).startswith(str(DATA_DIR)) and path.suffix in (".mz3", ".gii", ".bin"):
            self.send_header("Cache-Control", "public, max-age=86400")
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    # -- safe static path resolution --
    def _resolve_static(self, url_path: str):
        if url_path.startswith("/data/"):
            base, rel = DATA_DIR, url_path[len("/data/"):]
        else:
            base, rel = WEB_DIR, url_path.lstrip("/") or "index.html"
        target = (base / rel).resolve()
        try:
            target.relative_to(base.resolve())  # prevent ../ traversal
        except ValueError:
            return None
        return target

    # -- routing --
    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path.startswith("/api/"):
            return self._handle_api_get(path, parse_qs(parsed.query))
        target = self._resolve_static(path)
        if target is None:
            return self._send_json({"error": "forbidden"}, 403)
        self._send_file(target)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if not path.startswith("/api/"):
            return self._send_json({"error": "not found"}, 404)
        self._handle_api_post(path, parse_qs(parsed.query))

    def _handle_api_get(self, path, query):
        if path == "/api/config":
            return self._send_json({
                "port": PORT,
                "autosync_interval": AUTOSYNC_INTERVAL,
                "root": str(ROOT),
                **dataset_info(),
            })
        if path == "/api/notes":
            with _notes_lock:
                return self._send_json(load_notes())
        if path == "/api/git/status":
            st = git.status()
            st["last_sync"] = _state["last_sync"]
            return self._send_json(st)
        if path == "/api/sync/check":
            res = git.pull() if git.is_repo() and git.has_remote() else {"error": "no remote"}
            st = git.status()
            st["check"] = res
            st["last_sync"] = _state["last_sync"]
            return self._send_json(st)
        if path == "/api/research":
            atlas = (query.get("atlas") or [""])[0]
            region = (query.get("region") or [""])[0]
            offset = _qint(query, "offset", 0)
            limit = _qint(query, "limit", 12)
            return self._send_json(_research_lookup(atlas=atlas, region=region, offset=offset, limit=limit))
        if path == "/api/research/coord":
            try:
                xyz = [float((query.get(k) or ["nan"])[0]) for k in ("x", "y", "z")]
            except ValueError:
                return self._send_json({"error": "x,y,z required"}, 400)
            return self._send_json(_research_lookup(coord=xyz, offset=_qint(query, "offset", 0), limit=_qint(query, "limit", 12)))
        return self._send_json({"error": "unknown endpoint", "path": path}, 404)

    def _handle_api_post(self, path, query):
        if path == "/api/notes":
            obj = self._read_json_body()
            if not valid_notes(obj):
                return self._send_json({"error": "invalid notes payload"}, 400)
            with _notes_lock:
                save_notes(obj)
            return self._send_json({"ok": True})
        if path == "/api/git/push":
            return self._send_json(_with_status(git.push()))
        if path == "/api/git/pull":
            return self._send_json(_with_status(git.pull()))
        if path == "/api/sync/now":
            res = git.autosync()
            _state["last_sync"] = _now_ms()
            _state["last_sync_result"] = res
            return self._send_json(_with_status(res))
        return self._send_json({"error": "unknown endpoint", "path": path}, 404)


def _with_status(result: dict) -> dict:
    st = git.status()
    st["result"] = result
    st["last_sync"] = _state["last_sync"]
    return st


# --- research (lazy: coord2region imported only on demand) -------------------

def _qint(query, name, default):
    try:
        return int((query.get(name) or [str(default)])[0])
    except (ValueError, TypeError):
        return default


def _research_lookup(atlas: str = "", region: str = "", coord=None, offset: int = 0, limit: int = 12) -> dict:
    try:
        import research  # local module
    except Exception as e:  # pragma: no cover
        return {"available": False, "error": f"research backend unavailable: {e}"}
    return research.lookup(ROOT, atlas=atlas, region=region, coord=coord, offset=offset, limit=limit)


# --- autosync background loop ------------------------------------------------

def _now_ms():
    import time
    return int(time.time() * 1000)


def _autosync_loop(stop: threading.Event):
    # First tick: a startup reconcile so the app opens already in sync.
    while True:
        try:
            if git.is_repo() and git.has_remote():
                res = git.autosync()
                _state["last_sync"] = _now_ms()
                _state["last_sync_result"] = res
                if res.get("error"):
                    print(f"[autosync] {res['error']}")
                elif res.get("pulled") or res.get("pushed") or res.get("committed"):
                    print(f"[autosync] {res}")
        except Exception as e:  # never let the loop die
            print(f"[autosync] error: {e}")
        if stop.wait(AUTOSYNC_INTERVAL):
            return


# --- entrypoint --------------------------------------------------------------

def main():
    global PORT
    configured = PORT
    stop = threading.Event()
    threading.Thread(target=_autosync_loop, args=(stop,), daemon=True).start()

    # Bind the configured port, or the next free one if it's taken.
    httpd = None
    for p in range(configured, configured + 20):
        try:
            httpd = ThreadingHTTPServer((HOST, p), Handler)
            PORT = p
            break
        except OSError:
            continue
    if httpd is None:
        raise SystemExit(f"No free port in {configured}..{configured + 19}; close whatever is using them.")
    if PORT != configured:
        print(f"port {configured} was busy — using {PORT} instead")

    url = f"http://{HOST}:{PORT}/"
    print(f"3D Brain companion running at {url}")
    print(f"  repo: {ROOT}")
    print(f"  autosync every {AUTOSYNC_INTERVAL}s  (Ctrl+C to stop)")
    if OPEN_BROWSER:
        try:
            import webbrowser
            webbrowser.open(url)
        except Exception:
            pass
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nshutting down...")
    finally:
        stop.set()
        httpd.shutdown()


if __name__ == "__main__":
    main()
