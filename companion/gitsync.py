"""Git synchronization engine for the 3D Brain notes store.

The browser cannot run git, so this module (driven by server.py) performs all
git operations on the user's behalf using their existing credentials.

Design goals
------------
* **Never lose a note.** notes/notes.json is merged at the *field* level
  (union of notes by id, newest ``modified`` wins) rather than relying on
  git's line-based merge, which would conflict constantly on a JSON blob.
  Deletions are represented as tombstones (``deleted: true``) so they also
  survive a merge.
* **Never hang the server.** Every network git call has a timeout and
  ``GIT_TERMINAL_PROMPT=0`` so a missing credential fails fast instead of
  blocking on an invisible prompt.
* **Only auto-commit notes.** Auto-commit is scoped to ``notes/`` so a
  half-finished code edit is never pushed by the background loop. Auto-pull,
  however, integrates everything from the remote.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Optional

# Relative path (POSIX form) of the notes store inside the repo.
NOTES_REL = "notes/notes.json"

# Network operations get a hard timeout; local ones a shorter one.
NET_TIMEOUT = 90
LOCAL_TIMEOUT = 20

EMPTY_NOTES = {"version": 1, "global": [], "regions": {}}


def merge_note_lists(a: list, b: list) -> list:
    """Union two lists of notes by id; newest ``modified`` wins.

    A note is ``{id, text, created, modified, deleted?}``. Tombstones
    (``deleted: true``) merge like any other note, so a delete made on one
    computer propagates as long as its ``modified`` is the most recent.
    """
    by_id: dict[str, dict] = {}
    for note in (a or []) + (b or []):
        nid = note.get("id")
        if not nid:
            continue
        cur = by_id.get(nid)
        if cur is None or note.get("modified", 0) >= cur.get("modified", 0):
            by_id[nid] = note
    # Stable order: by creation time, then id.
    return sorted(by_id.values(), key=lambda n: (n.get("created", 0), n.get("id", "")))


def merge_notes_objects(ours: dict, theirs: dict) -> dict:
    """Three-way-free merge of two whole notes.json objects."""
    ours = ours or EMPTY_NOTES
    theirs = theirs or EMPTY_NOTES
    merged = {
        "version": max(ours.get("version", 1), theirs.get("version", 1)),
        "global": merge_note_lists(ours.get("global", []), theirs.get("global", [])),
        "regions": {},
    }
    keys = set(ours.get("regions", {})) | set(theirs.get("regions", {}))
    for key in keys:
        merged["regions"][key] = merge_note_lists(
            ours.get("regions", {}).get(key, []),
            theirs.get("regions", {}).get(key, []),
        )
    return merged


CACHE_REL = "data/research_cache.json"
# Files the autosync loop may commit on its own (app-generated, never hand-edited code).
AUTO_PATHS = [NOTES_REL, CACHE_REL]


def merge_cache_objects(ours: dict, theirs: dict) -> dict:
    """Union the research cache by region key; newer ``generated`` wins."""
    out = dict(ours or {})
    for k, v in (theirs or {}).items():
        cur = out.get(k)
        if cur is None or v.get("generated", 0) >= cur.get("generated", 0):
            out[k] = v
    return out


# Per-file mergers used to auto-resolve pull conflicts on app-managed JSON.
def _merge_file(rel, ours, theirs):
    if rel == NOTES_REL:
        return merge_notes_objects(ours or EMPTY_NOTES, theirs or EMPTY_NOTES)
    if rel == CACHE_REL:
        return merge_cache_objects(ours or {}, theirs or {})
    return None


class GitError(Exception):
    pass


class GitSync:
    def __init__(self, root: Path):
        self.root = Path(root).resolve()

    # ---- low-level ---------------------------------------------------------

    def _git(self, *args: str, timeout: int = LOCAL_TIMEOUT, check: bool = False):
        """Run a git command in the repo. Returns (rc, stdout, stderr)."""
        env = {
            "GIT_TERMINAL_PROMPT": "0",  # fail instead of prompting for a password
            "GIT_OPTIONAL_LOCKS": "0",
        }
        try:
            proc = subprocess.run(
                ["git", "-C", str(self.root), *args],
                capture_output=True,
                text=True,
                timeout=timeout,
                env={**_base_env(), **env},
            )
        except subprocess.TimeoutExpired:
            raise GitError(f"git {args[0]} timed out after {timeout}s")
        if check and proc.returncode != 0:
            raise GitError(proc.stderr.strip() or f"git {args[0]} failed")
        return proc.returncode, proc.stdout.strip(), proc.stderr.strip()

    def _show(self, ref: str) -> Optional[dict]:
        """Read a JSON file at ``ref`` (e.g. ``HEAD:notes/notes.json``). None if absent."""
        rc, out, _ = self._git("show", ref)
        if rc != 0 or not out:
            return None
        try:
            return json.loads(out)
        except json.JSONDecodeError:
            return None

    # ---- introspection -----------------------------------------------------

    def is_repo(self) -> bool:
        rc, out, _ = self._git("rev-parse", "--is-inside-work-tree")
        return rc == 0 and out == "true"

    def has_remote(self) -> bool:
        rc, out, _ = self._git("remote")
        return rc == 0 and bool(out)

    def branch(self) -> Optional[str]:
        rc, out, _ = self._git("rev-parse", "--abbrev-ref", "HEAD")
        return out if rc == 0 and out != "HEAD" else (out or None)

    def upstream(self) -> Optional[str]:
        rc, out, _ = self._git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
        return out if rc == 0 else None

    def ahead_behind(self) -> tuple[int, int]:
        """(ahead, behind) relative to upstream. (0,0) if no upstream."""
        if not self.upstream():
            return (0, 0)
        rc, out, _ = self._git("rev-list", "--left-right", "--count", "@{u}...HEAD")
        if rc != 0 or not out:
            return (0, 0)
        try:
            behind, ahead = (int(x) for x in out.split())
            return (ahead, behind)
        except ValueError:
            return (0, 0)

    def notes_dirty(self) -> bool:
        rc, out, _ = self._git("status", "--porcelain", "--", "notes/")
        return rc == 0 and bool(out.strip())

    def last_commit(self) -> Optional[str]:
        rc, out, _ = self._git("log", "-1", "--pretty=%h %s (%cr)")
        return out if rc == 0 and out else None

    def status(self) -> dict:
        if not self.is_repo():
            return {
                "is_repo": False, "has_remote": False, "has_upstream": False,
                "branch": None, "ahead": 0, "behind": 0, "notes_dirty": False,
                "last_commit": None, "error": None,
            }
        ahead, behind = self.ahead_behind()
        return {
            "is_repo": True,
            "has_remote": self.has_remote(),
            "has_upstream": self.upstream() is not None,
            "branch": self.branch(),
            "ahead": ahead,
            "behind": behind,
            "notes_dirty": self.notes_dirty(),
            "last_commit": self.last_commit(),
            "error": None,
        }

    # ---- mutating operations ----------------------------------------------

    def _existing_auto_paths(self) -> list[str]:
        return [p for p in AUTO_PATHS if (self.root / p).exists()]

    def commit_notes_if_dirty(self, message: str) -> bool:
        """Stage and commit app-managed files (notes + research cache). True if committed."""
        paths = self._existing_auto_paths()
        if not paths:
            return False
        rc, out, _ = self._git("status", "--porcelain", "--", *paths)
        if rc != 0 or not out.strip():
            return False
        self._git("add", "--", *paths, check=True)
        rc, out, _ = self._git("diff", "--cached", "--name-only")
        if rc != 0 or not out.strip():
            return False
        self._git("commit", "-m", message, check=True)
        return True

    def fetch(self) -> None:
        if self.has_remote():
            self._git("fetch", "--quiet", timeout=NET_TIMEOUT)

    def pull(self) -> dict:
        """Integrate remote changes. Field-merges notes.json on conflict.

        Returns a result dict: {pulled: bool, merged_notes: bool, conflicts: [...]}.
        """
        result = {"pulled": False, "merged_notes": False, "conflicts": [], "error": None}
        if not self.upstream():
            result["error"] = "no upstream branch configured"
            return result

        # Make sure local note edits are in history before we merge.
        self.commit_notes_if_dirty("autosync: local notes before pull")
        self.fetch()
        ahead, behind = self.ahead_behind()
        if behind == 0:
            return result  # already up to date

        # Snapshot ours/theirs for each app-managed file before attempting the merge.
        before = {rel: (self._show("HEAD:" + rel), self._show("@{u}:" + rel)) for rel in AUTO_PATHS}

        rc, out, err = self._git("merge", "--no-edit", "@{u}", timeout=NET_TIMEOUT)
        if rc == 0:
            result["pulled"] = True
            return result

        # Merge failed. We auto-resolve only app-managed JSON; anything else is the
        # user's code — back off and let them resolve it.
        _, unmerged, _ = self._git("diff", "--name-only", "--diff-filter=U")
        conflicted = [p for p in unmerged.splitlines() if p.strip()]
        unhandled = [p for p in conflicted if p not in AUTO_PATHS]
        if unhandled:
            self._git("merge", "--abort")
            result["error"] = "remote has conflicting changes outside app data; resolve manually"
            result["conflicts"] = unhandled
            return result

        for rel in conflicted:
            ours, theirs = before.get(rel, (None, None))
            merged = _merge_file(rel, ours, theirs)
            if merged is None:
                continue
            f = self.root / rel
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(json.dumps(merged, indent=2) + "\n")
            self._git("add", "--", rel, check=True)
        self._git("commit", "--no-edit", check=True)
        result["pulled"] = True
        result["merged_notes"] = NOTES_REL in conflicted
        return result

    def push(self) -> dict:
        """Commit notes and push. If rejected (behind remote), pull then retry once."""
        result = {"pushed": False, "committed": False, "error": None}
        if not self.has_remote():
            result["error"] = "no git remote configured"
            return result
        result["committed"] = self.commit_notes_if_dirty("autosync: notes")

        def _do_push():
            if self.upstream():
                return self._git("push", "--quiet", timeout=NET_TIMEOUT)
            branch = self.branch() or "main"
            return self._git("push", "--quiet", "-u", "origin", branch, timeout=NET_TIMEOUT)

        rc, out, err = _do_push()
        if rc == 0:
            result["pushed"] = True
            return result

        # Non-fast-forward? Integrate then retry.
        pull_res = self.pull()
        if pull_res.get("error"):
            result["error"] = pull_res["error"]
            return result
        rc, out, err = _do_push()
        result["pushed"] = rc == 0
        if rc != 0:
            result["error"] = err or "push failed"
        return result

    def autosync(self) -> dict:
        """One full reconcile: commit local notes, pull remote, push. Used by the
        10-minute loop and by manual 'sync now'."""
        out = {"committed": False, "pulled": False, "pushed": False, "error": None}
        if not self.is_repo() or not self.has_remote():
            out["error"] = "not a git repo with a remote yet"
            return out
        try:
            out["committed"] = self.commit_notes_if_dirty("autosync: notes")
            pr = self.pull()
            out["pulled"] = pr.get("pulled", False)
            if pr.get("error"):
                out["error"] = pr["error"]
                return out  # don't push over an unresolved code conflict
            ps = self.push()
            out["pushed"] = ps.get("pushed", False)
            out["committed"] = out["committed"] or ps.get("committed", False)
            if ps.get("error"):
                out["error"] = ps["error"]
        except GitError as e:
            out["error"] = str(e)
        return out


def _base_env() -> dict:
    """Inherit the user's environment so SSH keys / credential helpers work."""
    import os
    return dict(os.environ)
