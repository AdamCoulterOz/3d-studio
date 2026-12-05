"""Builds designs: runs the build123d engine (engine/worker.py) in a separate
process with limits, then puts the results in the workspace's design/ folder.

A design lives in design/<name>/:
    <name>.py                the script (literal P = {...} and build())
    <name>.parameters.json   the values P had for this build
    <name>.stl, <name>.step  exports
    <name>.glb               what the web viewer shows
    renders/*.png            six views, a perspective view and a contact sheet
    result.json              the measured result
    build.log                what the script printed
    versions/<time>.py       earlier scripts, kept when a build replaces one
"""
from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import quote

from .workspace import WorkspaceError, Workspaces, check_path, design_name

ENGINE = Path(__file__).resolve().parent / "engine"
EXAMPLES = ENGINE / "examples"
MAX_SCRIPT = 256 * 1024


class BuildError(WorkspaceError):
    pass


def _run(args: list[str], cwd: Path, timeout: float) -> subprocess.CompletedProcess:
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(cwd), "LANG": "C.UTF-8",
           "MPLCONFIGDIR": str(cwd / ".mpl"), "PYTHONDONTWRITEBYTECODE": "1"}
    proc = subprocess.Popen([sys.executable, "-I", "-B", *args], cwd=cwd, env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.communicate()
        raise BuildError("TIMEOUT", f"The build took longer than {int(timeout)} s and was stopped.") from None
    return subprocess.CompletedProcess(args, proc.returncode, out, err)


def _last_error(stderr: str) -> str:
    lines = [l for l in stderr.strip().splitlines() if l.strip()]
    tail = "\n".join(lines[-12:])
    return tail[-3000:] or "The engine stopped without saying why."


class Engine:
    def __init__(self, workspaces: Workspaces, scratch: str | Path, viewer_url: str | None = None):
        self.ws = workspaces
        self.scratch = Path(scratch)
        self.scratch.mkdir(parents=True, exist_ok=True)
        self.viewer_url = viewer_url.rstrip("/") if viewer_url else None
        self.lock = threading.Lock()

    def viewer_link(self, ws: str, name: str | None = None) -> str | None:
        if not self.viewer_url:
            return None
        # 3D Studio's web app: the workspace's Design screen, opened on this design.
        return f"{self.viewer_url}/#/w/{ws}/design" + (f"/{quote(name, safe='')}" if name else "")

    # ---- reading designs ----
    def designs(self, ws: str) -> list[dict]:
        root = self.ws.get(ws).dir / "design"
        out = []
        if root.is_dir():
            for d in sorted(root.iterdir()):
                if d.is_dir() and not d.name.startswith(".") and (d / f"{d.name}.py").is_file():
                    result = d / "result.json"
                    info = {"name": d.name, "script": f"design/{d.name}/{d.name}.py"}
                    if result.is_file():
                        try:
                            r = json.loads(result.read_text())
                            info.update({k: r.get(k) for k in ("valid", "size_mm", "completed_at", "problems")})
                        except ValueError:
                            pass
                    out.append(info)
        return out

    def result(self, ws: str, name: str) -> dict:
        f = self.ws.design_dir(ws, name) / "result.json"
        if not f.is_file():
            raise BuildError("NOT_BUILT", f"Design {name} has not been built yet.")
        return json.loads(f.read_text())

    # ---- building ----
    def build(self, ws: str, name: str, script: str | None = None, parameters: dict | None = None,
              inputs: dict[str, str] | None = None, mode: str | None = None, timeout_s: float = 300) -> dict:
        name = design_name(name)
        if mode is not None and mode not in ("solid", "mesh"):
            raise BuildError("INVALID_ARGUMENT", "mode must be solid or mesh.")
        # Read the saved design only while holding the lock, so a queued edit
        # starts from the latest finished build instead of a stale copy.
        if not self.lock.acquire(timeout=timeout_s):
            raise BuildError("BUSY", "Another build is still running; try again shortly.")
        try:
            return self._build_saved(ws, name, script, parameters, inputs, mode, timeout_s)
        finally:
            self.lock.release()

    def _build_saved(self, ws, name, script, parameters, inputs, mode, timeout_s) -> dict:
        ddir = self.ws.design_dir(ws, name)
        if mode is None:
            # An existing design keeps the mode it was last built in (model_open makes mesh designs).
            mode = "solid"
            try:
                mode = json.loads((ddir / "result.json").read_text()).get("mode") or "solid"
            except (OSError, ValueError, AttributeError):
                pass
        saved_script, saved_params, saved_inputs = ddir / f"{name}.py", ddir / f"{name}.parameters.json", ddir / f"{name}.inputs.json"
        if script is None:
            if not saved_script.is_file():
                raise BuildError("NOT_FOUND", f"Design {name} has no saved script yet; send script.")
            script = saved_script.read_text()
        if not script.strip() or len(script.encode()) > MAX_SCRIPT:
            raise BuildError("INVALID_ARGUMENT", "script must be nonempty Python no larger than 256 KiB.")
        if parameters is not None and not isinstance(parameters, dict):
            raise BuildError("INVALID_ARGUMENT", "parameters must be an object.")
        if inputs is None and saved_inputs.is_file():
            inputs = json.loads(saved_inputs.read_text())
        resolved: dict[str, str] = {}
        for alias, rel in (inputs or {}).items():
            if not re.match(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$", alias):
                raise BuildError("INVALID_ARGUMENT", "Each input needs a plain name, like scan or base.")
            p = self.ws.resolve(ws, rel)
            if not p.is_file():
                raise BuildError("NOT_FOUND", f"There is no file {rel} in the workspace.")
            resolved[alias] = str(p)
        previous = {}
        if saved_params.is_file() and script is not None:
            try:
                previous = json.loads(saved_params.read_text())
            except ValueError:
                previous = {}
        return self._build(ws, name, ddir, script, previous, parameters or {}, inputs or {}, resolved, mode, timeout_s)

    def _build(self, ws, name, ddir, script, previous, overrides, inputs, resolved, mode, timeout_s) -> dict:
        started = time.monotonic()
        job = Path(tempfile.mkdtemp(prefix=f"{name}-", dir=self.scratch))
        try:
            left = lambda: max(1.0, timeout_s - (time.monotonic() - started))
            (job / f"{name}.py").write_text(script)
            # Saved values carry over only for names this script still declares.
            req = {"output": str(job), "name": name, "script": str(job / f"{name}.py"),
                   "parameters": str(job / "overrides.json"), "mode": mode, "inputs": resolved}
            (job / "request.json").write_text(json.dumps(req))
            declared = self._declared(job, req, left())
            merged = {k: v for k, v in previous.items() if k in declared}
            merged.update(overrides)
            (job / "overrides.json").write_text(json.dumps(merged))
            effective = json.loads(self._step("parameters", job, left()).stdout)
            # Build and inspect with the full effective values, so a declared default
            # (such as print_in_place_clearance_mm) counts on the first build too.
            (job / "overrides.json").write_text(json.dumps(effective))
            built = self._step("build", job, left())
            if (job / f"{name}.project.json").exists():
                raise BuildError("NOT_SUPPORTED", "Multi-colour 3MF projects (project_3mf) are not supported in Model yet; return a shape and slice it in Slice.")
            result = json.loads(self._step("inspect", job, left()).stdout)
            source = job / (f"{name}.step" if mode == "solid" else f"{name}.stl")
            _run([str(ENGINE / "viewer.py"), str(source), str(job / f"{name}.glb"), name], job, left())
            (job / f"{name}.parameters.json").write_text(json.dumps(effective, indent=2))
            (job / "build.log").write_text((built.stdout + "\n" + built.stderr)[-200_000:])
            return self._publish(ws, name, ddir, job, result, built.stdout, inputs, mode, time.monotonic() - started)
        finally:
            shutil.rmtree(job, ignore_errors=True)

    def _declared(self, job: Path, req: dict, timeout: float) -> set[str]:
        (job / "overrides.json").write_text("{}")
        return set(json.loads(self._step("parameters", job, timeout).stdout))

    def _step(self, mode: str, job: Path, timeout: float) -> subprocess.CompletedProcess:
        r = _run([str(ENGINE / "worker.py"), mode, str(job / "request.json")], job, timeout)
        if r.returncode != 0:
            raise BuildError("BUILD_FAILED" if mode == "build" else "ENGINE_FAILED", _last_error(r.stderr))
        return r

    def _publish(self, ws, name, ddir, job, result, printed, inputs, mode, seconds) -> dict:
        base = f"design/{name}"
        src = {"app": "model", "design": name}
        # Keep the script this build replaces.
        old = ddir / f"{name}.py"
        new_script = (job / f"{name}.py").read_text()
        if old.is_file() and old.read_text() != new_script:
            stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(old.stat().st_mtime))
            self.ws.publish(ws, old, f"{base}/versions/{stamp}.py", src)
        files = {}
        for ext in ["py", "parameters.json", "stl"] + (["step"] if mode == "solid" else []) + ["glb"]:
            files[ext] = self.ws.publish(ws, job / f"{name}.{ext}", f"{base}/{name}.{ext}", src)["path"]
        if mode == "mesh":
            # A mesh build has no STEP: drop the one an earlier solid build left, so
            # nothing downstream slices the old geometry.
            self.ws.remove(ws, f"{base}/{name}.step", src)
        if inputs:
            (job / f"{name}.inputs.json").write_text(json.dumps(inputs, indent=2))
            self.ws.publish(ws, job / f"{name}.inputs.json", f"{base}/{name}.inputs.json", src)
        else:
            # Inputs cleared (or never set): no saved mapping may bring old ones back.
            self.ws.remove(ws, f"{base}/{name}.inputs.json", src)
        self.ws.publish(ws, job / "build.log", f"{base}/build.log", src)
        renders = {}
        for view, path in (result.get("renders") or {}).items():
            renders[view] = self.ws.publish(ws, Path(path), f"{base}/renders/{view}.png", src)["path"]
        printed = printed.strip()
        out = {k: v for k, v in result.items() if k != "renders"}
        out.update({
            "status": "completed", "workspace": ws, "design": name, "mode": mode,
            "files": files, "renders": renders, "inputs": inputs or None,
            "completed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "seconds": round(seconds, 1),
            "viewer_url": self.viewer_link(ws, name),
            "next": "Look at renders.perspective (model_view) before the next change: say what is wrong against what you are making, then fix that.",
        })
        if printed:
            out["printed"] = printed if len(printed) <= 4000 else printed[:4000] + "\n[cut at 4000 characters; build.log has the rest]"
        (job / "result.json").write_text(json.dumps(out, indent=2))
        self.ws.publish(ws, job / "result.json", f"{base}/result.json", src)
        return out

    # ---- fit ----
    def check_fit(self, ws: str, model: str, reference: str, transform: dict | None, clearance_mm: float, timeout_s: float = 120) -> dict:
        paths = {}
        for key, rel in (("model", model), ("reference", reference)):
            check_path(rel)
            if not rel.lower().endswith(".stl"):
                raise BuildError("INVALID_ARGUMENT", f"{key} must be an STL file in the workspace.")
            p = self.ws.resolve(ws, rel)
            if not p.is_file():
                raise BuildError("NOT_FOUND", f"There is no file {rel} in the workspace.")
            paths[key] = str(p)
        job = Path(tempfile.mkdtemp(prefix="fit-", dir=self.scratch))
        try:
            (job / "request.json").write_text(json.dumps({**paths, "transform": transform or {}, "clearance_mm": clearance_mm}))
            r = self._step("fit", job, timeout_s)
            return {"workspace": ws, "model": model, "reference": reference, **json.loads(r.stdout)}
        finally:
            shutil.rmtree(job, ignore_errors=True)


# ---- the cookbook ----
_FIELDS = {"Use for": "use_for", "Pattern": "pattern", "Modelled on": "modelled_on",
           "Published sizes used": "published_sizes", "Concept": "concept", "What makes this good": "what_makes_this_good"}
ORDER = ["cable_clip", "wall_hook", "drawer_divider", "organizer_tray", "plant_pot", "knurled_knob", "phone_stand",
         "swept_hook", "loft_handle", "shelf_bracket", "broom_grip", "desk_edge_cable_holder", "threaded_jar",
         "desk_clamp_hook", "bag_clip", "hinged_box", "bistable_clicker", "chainmail", "trigger_capo"]


def examples() -> list[dict]:
    out = []
    for f in sorted(EXAMPLES.glob("*.py")):
        script = f.read_text()
        m = re.match(r'\s*"""([\s\S]*?)"""', script)
        lines = (m.group(1) if m else "").split("\n")
        ex = {"name": f.stem, "title": (lines.pop(0) if lines else f.stem).strip(), "script": script, **{v: "" for v in _FIELDS.values()}}
        field = None
        for line in lines:
            s = re.match(r"^([A-Z][A-Za-z ]+):\s*(.*)$", line)
            if s and s.group(1) in _FIELDS:
                field = _FIELDS[s.group(1)]
                ex[field] = s.group(2).strip()
            elif field and line.strip():
                ex[field] += " " + line.strip()
        out.append(ex)
    rank = lambda n: ORDER.index(n) if n in ORDER else len(ORDER)
    return sorted(out, key=lambda e: (rank(e["name"]), e["name"]))


def design_guide() -> str:
    text = (ENGINE / "cad_design.txt").read_text()
    lines = "\n".join(f"{e['name']}: {e['use_for']}" for e in examples())
    return text.replace("{{EXAMPLES}}", lines)
