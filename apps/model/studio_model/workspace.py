"""The shared workspace folder, as docs/contracts/workspaces.md describes it.

Model reads anything in a workspace and writes only under design/. It never
creates or deletes a workspace: the Workspace app does that.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import time
from dataclasses import dataclass
from pathlib import Path

FOLDERS = ("sources", "design", "slice")
_ID = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")


class WorkspaceError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def valid_id(value: object) -> bool:
    return isinstance(value, str) and len(value) <= 48 and bool(_ID.match(value))


def design_name(value: object) -> str:
    """A design's name: also its folder under design/ and its file stem."""
    if not isinstance(value, str) or not _NAME.match(value):
        raise WorkspaceError("INVALID_NAME", "A design name is letters, digits, - and _, up to 64 characters, like shelf_bracket.")
    return value


def check_path(rel: object) -> list[str]:
    if not isinstance(rel, str) or not rel:
        raise WorkspaceError("INVALID_PATH", "A path inside the workspace is required, like sources/part.stl.")
    parts = rel.split("/")
    if len(parts) < 2 or len(parts) > 9 or parts[0] not in FOLDERS:
        raise WorkspaceError("INVALID_PATH", "A path must start with sources/, design/ or slice/ and name a file.")
    for p in parts[1:]:
        if not p or p in (".", "..") or p.startswith(".") or len(p) > 120 or re.search(r"[\\\x00-\x1f\x7f]", p):
            raise WorkspaceError("INVALID_PATH", f'"{rel}" is not an allowed path.')
    return parts


@dataclass
class Workspace:
    id: str
    name: str
    dir: Path


class Workspaces:
    def __init__(self, root: str | Path, app: str = "model"):
        self.root = Path(root).resolve()
        self.app = app

    def _no_links(self, p: Path) -> None:
        rel = p.relative_to(self.root)
        cur = self.root
        for part in rel.parts:
            cur = cur / part
            try:
                if stat.S_ISLNK(os.lstat(cur).st_mode):
                    raise WorkspaceError("UNSAFE_PATH", "A path goes through a link.")
            except FileNotFoundError:
                return

    def get(self, ws: str) -> Workspace:
        if not valid_id(ws):
            raise WorkspaceError("INVALID_WORKSPACE", "That is not a workspace ID.")
        d = self.root / ws
        self._no_links(d / "workspace.json")
        try:
            record = json.loads((d / "workspace.json").read_text())
        except (FileNotFoundError, NotADirectoryError):
            raise WorkspaceError("NOT_FOUND", f'There is no workspace "{ws}". Create one with the Workspace app.') from None
        except ValueError:
            raise WorkspaceError("BROKEN_WORKSPACE", f'Workspace "{ws}" has an unreadable workspace.json.') from None
        if record.get("version") != 1 or record.get("id") != ws:
            raise WorkspaceError("BROKEN_WORKSPACE", f'Workspace "{ws}" has an invalid workspace.json.')
        return Workspace(ws, str(record.get("name", ws)), d)

    def list(self) -> list[Workspace]:
        out = []
        if not self.root.is_dir():
            return out
        for d in sorted(self.root.iterdir()):
            if d.name.startswith(".") or not valid_id(d.name) or not d.is_dir():
                continue
            try:
                out.append(self.get(d.name))
            except WorkspaceError:
                pass
        return out

    def resolve(self, ws: str, rel: str) -> Path:
        w = self.get(ws)
        p = w.dir.joinpath(*check_path(rel))
        self._no_links(p)
        return p

    def design_dir(self, ws: str, name: str) -> Path:
        w = self.get(ws)
        d = w.dir / "design" / design_name(name)
        self._no_links(d)
        return d

    def latest_log(self, ws: str) -> dict[str, dict]:
        w = self.get(ws)
        latest: dict[str, dict] = {}
        try:
            text = (w.dir / "log.jsonl").read_text()
        except FileNotFoundError:
            return latest
        for line in text.splitlines():
            try:
                e = json.loads(line)
                latest[e["path"]] = e
            except (ValueError, KeyError, TypeError):
                continue
        return latest

    def files(self, ws: str, folder: str | None = None) -> list[dict]:
        w = self.get(ws)
        latest = self.latest_log(ws)
        out = []
        for f in (folder,) if folder else FOLDERS:
            base = w.dir / f
            if not base.is_dir():
                continue
            for dirpath, dirnames, filenames in os.walk(base):
                dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
                for n in sorted(filenames):
                    if n.startswith("."):
                        continue
                    p = Path(dirpath) / n
                    st = os.lstat(p)
                    if not stat.S_ISREG(st.st_mode):
                        continue
                    rel = p.relative_to(w.dir).as_posix()
                    entry = {"path": rel, "size": st.st_size, "modified": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(st.st_mtime))}
                    log = latest.get(rel)
                    if log and log.get("action") != "remove" and log.get("size") == st.st_size and log.get("sha256"):
                        entry["sha256"] = log["sha256"]
                    out.append(entry)
        return out

    def append_log(self, ws: str, action: str, rel: str, size: int | None = None, sha256: str | None = None, source: dict | None = None) -> None:
        w = self.get(ws)
        entry = {"time": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z", "app": self.app, "action": action, "path": rel}
        if size is not None:
            entry["size"] = size
        if sha256:
            entry["sha256"] = sha256
        if source:
            entry["source"] = source
        fd = os.open(w.dir / "log.jsonl", os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o660)
        try:
            os.write(fd, (json.dumps(entry) + "\n").encode())
        finally:
            os.close(fd)

    def publish(self, ws: str, src: Path, rel: str, source: dict | None = None) -> dict:
        """Puts a finished file at design/<rel>: copy beside it under a hidden name, then rename; then log it."""
        parts = check_path(rel)
        if parts[0] != "design":
            raise WorkspaceError("INVALID_PATH", "Model writes only under design/.")
        dest = self.resolve(ws, rel)
        dest.parent.mkdir(parents=True, exist_ok=True)
        self._no_links(dest.parent)
        tmp = dest.parent / f".incoming-{secrets.token_hex(8)}"
        h = hashlib.sha256()
        with open(src, "rb") as fin, open(tmp, "xb") as fout:
            for chunk in iter(lambda: fin.read(1 << 20), b""):
                h.update(chunk)
                fout.write(chunk)
            fout.flush()
            os.fsync(fout.fileno())
        existed = dest.exists()
        os.replace(tmp, dest)
        size = dest.stat().st_size
        self.append_log(ws, "replace" if existed else "add", rel, size, h.hexdigest(), source)
        return {"path": rel, "size": size, "sha256": h.hexdigest()}

    def remove(self, ws: str, rel: str, source: dict | None = None) -> bool:
        """Removes design/<rel> if it is there, and logs the removal."""
        parts = check_path(rel)
        if parts[0] != "design":
            raise WorkspaceError("INVALID_PATH", "Model writes only under design/.")
        dest = self.resolve(ws, rel)
        self._no_links(dest.parent)
        try:
            dest.unlink()
        except FileNotFoundError:
            return False
        self.append_log(ws, "remove", rel, source=source)
        return True

    def write_text(self, ws: str, rel: str, text: str, source: dict | None = None) -> dict:
        tmp_dir = self.design_dir(ws, check_path(rel)[1]).parent / f".tmp-{secrets.token_hex(6)}"
        tmp_dir.mkdir(parents=True)
        try:
            f = tmp_dir / "file"
            f.write_text(text)
            return self.publish(ws, f, rel, source)
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)
