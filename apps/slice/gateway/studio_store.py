"""3D Studio workspaces for Slice (docs/contracts/workspaces.md).

Slice copies any file of a workspace (sources/, design/, slice/) out for Orca to
open, and writes only in slice/. A new file goes in under a hidden temporary name, then is linked into
place, so a reader never sees half a file and no file is ever replaced. A plate
with exactly the bytes of one already in slice/ is not written again.
"""
import hashlib
import json
import os
import re
import secrets
import stat
import time
from pathlib import Path

ID = re.compile(r'^[a-z0-9]+(-[a-z0-9]+)*$')
FOLDERS = ('sources', 'design', 'slice')
BAD_PART = re.compile(r'[\\\x00-\x1f\x7f]')

class StudioError(Exception): pass

def check_path(rel):
    """The parts of a workspace-relative path, or StudioError (contract: "File paths")."""
    if not isinstance(rel, str) or not rel: raise StudioError('A path inside the workspace is required, like design/bracket/bracket.stl.')
    parts = rel.split('/')
    if len(parts) < 2 or len(parts) > 9: raise StudioError('A path must be a folder and a file name, at most 8 folders deep.')
    if parts[0] not in FOLDERS: raise StudioError('A path must start with sources/, design/ or slice/.')
    for part in parts[1:]:
        if not part or part in ('.', '..') or part.startswith('.') or len(part) > 120 or BAD_PART.search(part):
            raise StudioError(f'"{rel}" is not an allowed path.')
    return parts

def safe_name(name):
    base = name.replace('\\', '/').rsplit('/', 1)[-1]
    base = BAD_PART.sub('', base).lstrip('.').strip()[:120]
    return base or 'file'

def _sha256_fd(fd):
    h = hashlib.sha256(); os.lseek(fd, 0, os.SEEK_SET)
    while True:
        chunk = os.read(fd, 1024 * 1024)
        if not chunk: break
        h.update(chunk)
    return h.hexdigest()

def _sha256_path(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try: return _sha256_fd(fd)
    finally: os.close(fd)

class StudioStore:
    def __init__(self, root, app='slice', max_bytes=256 * 1024 * 1024):
        self.root = Path(root); self.app = app; self.max_bytes = max_bytes

    def _workspace(self, workspace):
        if not isinstance(workspace, str) or len(workspace) > 48 or not ID.fullmatch(workspace):
            raise StudioError('That is not a 3D Studio workspace ID (like bracket-7k2p); get one from the Workspace app.')
        folder = self.root / workspace
        self._no_links(folder / 'workspace.json')
        try:
            record = json.loads((folder / 'workspace.json').read_text())
        except FileNotFoundError: raise StudioError(f'There is no workspace "{workspace}".') from None
        except (OSError, ValueError): raise StudioError(f'Workspace "{workspace}" has an unreadable workspace.json.') from None
        if not isinstance(record, dict) or record.get('version') != 1 or record.get('id') != workspace:
            raise StudioError(f'Workspace "{workspace}" has an invalid workspace.json.')
        return folder

    def _no_links(self, path):
        rel = os.path.relpath(path, self.root)
        if rel.startswith('..') or os.path.isabs(rel): raise StudioError('Path leaves the workspace root.')
        cur = self.root
        for part in Path(rel).parts:
            cur = cur / part
            try:
                if stat.S_ISLNK(os.lstat(cur).st_mode): raise StudioError('A path goes through a link.')
            except FileNotFoundError: return

    def resolve(self, workspace, rel):
        """The absolute path of a file in a workspace, after the contract's checks."""
        folder = self._workspace(workspace)
        target = folder.joinpath(*check_path(rel))
        self._no_links(target)
        return target

    def check(self, workspace):
        """Refuses a workspace ID that names no 3D Studio workspace."""
        self._workspace(workspace)

    def copy_out(self, workspace, rel, dest):
        """Copies one workspace file into ``dest`` (a private folder) for Orca to open, so Orca never
        writes into the workspace. Returns {workspace, path, file, size_bytes, sha256}; the copy sits
        in dest/<first 16 hex of its SHA-256>/<file name> and is reused only while it still holds those
        bytes; a copy Orca saved over is kept and the new one goes in a fresh folder."""
        target = self.resolve(workspace, rel)
        try: src = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
        except FileNotFoundError: raise StudioError(f'There is no file {rel} in workspace {workspace}.') from None
        except OSError as exc: raise StudioError(f'{rel} cannot be read: {exc.strerror}.') from None
        dest = Path(dest); dest.mkdir(parents=True, exist_ok=True, mode=0o700)
        tmp = dest / ('.incoming-' + secrets.token_hex(8))
        try:
            st = os.fstat(src)
            if not stat.S_ISREG(st.st_mode): raise StudioError(f'{rel} is not a file.')
            if st.st_size > self.max_bytes: raise StudioError(f'{rel} is too large to open here.')
            out = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            h = hashlib.sha256(); size = 0
            try:
                while True:
                    chunk = os.read(src, 1024 * 1024)
                    if not chunk: break
                    size += len(chunk)
                    if size > self.max_bytes: raise StudioError(f'{rel} is too large to open here.')
                    h.update(chunk); os.write(out, chunk)
                os.fsync(out)
            finally: os.close(out)
            digest = h.hexdigest()
            folder = dest / digest[:16]; folder.mkdir(exist_ok=True, mode=0o700)
            final = folder / safe_name(rel.rsplit('/', 1)[-1])
            if final.exists() and not final.is_symlink() and final.is_file() and _sha256_path(final) == digest: os.unlink(tmp)
            else:
                # Orca may have saved over an earlier copy: keep that and give this take a fresh folder.
                if final.exists() or final.is_symlink():
                    folder = dest / (digest[:16] + '-' + secrets.token_hex(4)); folder.mkdir(mode=0o700)
                    final = folder / final.name
                os.rename(tmp, final)
            return {'workspace': workspace, 'path': rel, 'file': str(final), 'size_bytes': size, 'sha256': digest}
        except BaseException:
            try: os.unlink(tmp)
            except FileNotFoundError: pass
            raise
        finally: os.close(src)

    def _log(self, folder, entry):
        line = (json.dumps(dict({'time': time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime()), 'app': self.app}, **entry), separators=(',', ':')) + '\n').encode()
        fd = os.open(folder / 'log.jsonl', os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o660)
        try: os.write(fd, line)
        finally: os.close(fd)

    def _same(self, folder, size, digest):
        """A file already in slice/ with exactly these bytes, by hashing it."""
        base = folder / 'slice'
        for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
            dirnames[:] = [d for d in dirnames if not d.startswith('.')]
            for name in filenames:
                if name.startswith('.'): continue
                full = Path(dirpath) / name
                try:
                    st = os.lstat(full)
                    if not stat.S_ISREG(st.st_mode) or st.st_size != size: continue
                    fd = os.open(full, os.O_RDONLY | os.O_NOFOLLOW)
                    try: same = _sha256_fd(fd) == digest
                    finally: os.close(fd)
                except OSError: continue
                if same: return full.relative_to(folder).as_posix()
        return None

    def add_slice(self, workspace, filename, source_path, source=None):
        """Copies a finished file into the workspace's slice/ folder and logs it.

        Returns {path, size_bytes, sha256} and existing: true when slice/ already held the same bytes."""
        folder = self._workspace(workspace)
        name = safe_name(filename)
        check_path('slice/' + name)
        base = folder / 'slice'
        self._no_links(base)
        try: os.mkdir(base, 0o2770)
        except FileExistsError: pass
        if not stat.S_ISDIR(os.lstat(base).st_mode): raise StudioError('slice/ is not a folder.')
        tmp = base / ('.incoming-' + secrets.token_hex(8))
        src = os.open(source_path, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            before = os.fstat(src)
            if not stat.S_ISREG(before.st_mode) or before.st_size <= 0 or before.st_size > self.max_bytes: raise StudioError('The plate file is empty, not a file or too large.')
            out = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o660)
            h = hashlib.sha256(); size = 0
            try:
                os.fchmod(out, 0o660)
                while True:
                    chunk = os.read(src, 1024 * 1024)
                    if not chunk: break
                    size += len(chunk)
                    if size > self.max_bytes: raise StudioError('The plate file is too large.')
                    h.update(chunk); os.write(out, chunk)
                os.fsync(out)
            finally: os.close(out)
        except BaseException:
            try: os.unlink(tmp)
            except FileNotFoundError: pass
            raise
        finally: os.close(src)
        digest = h.hexdigest()
        try:
            same = self._same(folder, size, digest)
            if same: return {'path': same, 'size_bytes': size, 'sha256': digest, 'existing': True}
            stem, dot, ext = name.partition('.')
            ext = dot + ext
            for n in range(1, 1000):
                rel = 'slice/' + (name if n == 1 else f'{stem}-{n}{ext}')
                try:
                    os.link(tmp, folder / rel)
                    break
                except FileExistsError: continue
            else: raise StudioError('Too many files with that name in slice/.')
        finally:
            try: os.unlink(tmp)
            except FileNotFoundError: pass
        entry = {'action': 'add', 'path': rel, 'size': size, 'sha256': digest}
        if source: entry['source'] = source
        self._log(folder, entry)
        return {'path': rel, 'size_bytes': size, 'sha256': digest}
