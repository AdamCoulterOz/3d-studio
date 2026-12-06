"""Slicer workspaces, one per 3D Studio workspace, sharing one bounded Orca worker.

Each 3D Studio workspace (a readable ID like bracket-7k2p) gets its own private slicer
workspace: an Orca profile, checkpoints and exports under an opaque ID derived from it.
Clients only ever see the Studio ID. Orca opens copies of workspace files and never
writes into the shared workspace; finished plates go into its slice/ folder through
StudioStore.
"""
import base64
import hashlib
import secrets
import os
import threading
import time
import json
import zipfile
from pathlib import Path
from studio_store import StudioError, safe_name

from setup_plan import NOZZLES, ORCA_MODELS
def orca_printer(printer_model, nozzle):
    """The (model, nozzle) a workspace starts on, from the target printer, or None for the default."""
    if printer_model is None and nozzle is None: return None
    if printer_model not in ORCA_MODELS: raise WorkspaceError('printer_model must be one of: '+', '.join(sorted(ORCA_MODELS)))
    nozzle='0.4' if nozzle is None else str(nozzle)
    if nozzle not in NOZZLES: raise WorkspaceError('nozzle must be one of: '+', '.join(NOZZLES))
    return ORCA_MODELS[printer_model],nozzle

class WorkspaceError(Exception): pass

class _ExportUnsettled(WorkspaceError):
    """The GUI may still own an export, so no later plate may be started."""

class Workspace:
    def __init__(self, backend, idle_seconds=900, hard_seconds=14400, clock=time.monotonic, studio=None):
        if not 1 <= idle_seconds <= hard_seconds <= 86400: raise ValueError('invalid workspace deadlines')
        self.backend, self.idle_seconds, self.hard_seconds, self.clock = backend, idle_seconds, hard_seconds, clock
        self.studio=studio
        self.lock=threading.RLock(); self.state='idle'; self.generation=0; self.workspace_id=None; self.active=0; self.shutting_down=False; self.storage_active=0; self.open_name=None
    def create(self):
        with self.lock:
            if self.shutting_down: raise WorkspaceError('server shutting down')
            workspace_id=secrets.token_urlsafe(32)
            self.backend.create(workspace_id)
            return {'workspace_id':workspace_id,'worker_busy':self.state!='idle'}
    def attach(self, workspace_id):
        with self.lock:
            if self.shutting_down: raise WorkspaceError('server shutting down')
            try: created=self.backend.attach(workspace_id)
            except ValueError as e: raise WorkspaceError(str(e)) from e
            return {'workspace_id':workspace_id,'created':created,'worker_busy':self.state!='idle'}
    @staticmethod
    def slot(studio_workspace):
        """The private slicer workspace ID for a 3D Studio workspace ID: 43 URL-safe characters."""
        if not isinstance(studio_workspace,str) or not studio_workspace: raise WorkspaceError('workspace must be a 3D Studio workspace ID, like bracket-7k2p')
        return base64.urlsafe_b64encode(hashlib.sha256(b'3d-studio:'+studio_workspace.encode()).digest()).decode().rstrip('=')
    def _studio(self):
        if self.studio is None: raise WorkspaceError('3D Studio workspaces are not set up on this server')
        return self.studio
    def open_studio(self, studio_workspace, printer_model=None, nozzle=None):
        """Opens the slicer on a 3D Studio workspace, making its private slicer workspace the first time."""
        try: self._studio().check(studio_workspace)
        except StudioError as exc: raise WorkspaceError(str(exc)) from exc
        workspace_id=self.slot(studio_workspace)
        with self.lock:
            # Say what the slicer is busy with, so the caller can close it or wait, instead of a bare refusal.
            if not self.shutting_down and self.state!='idle':
                held=self.open_name if self.workspace_id is not None and self.workspace_id==self.slot(self.open_name or '-') else None
                if self.state!='active': raise WorkspaceError('the slicer is starting or closing a workspace; try again in a moment')
                raise WorkspaceError(f'the slicer holds one workspace at a time and {held or "another workspace"} is open now. If that work is yours, save it and call slice_close'
                                     +(f' {{workspace: "{held}"}}' if held else '')+'; otherwise wait: it closes after 15 minutes without a call')
        self.attach(workspace_id)
        result=self.open(workspace_id,printer_model,nozzle)
        with self.lock:
            if self.workspace_id==workspace_id: self.open_name=studio_workspace
        return {'workspace':studio_workspace,'idle_expires_in':result['idle_expires_in'],'hard_expires_in':result['hard_expires_in']}
    def _setup_file(self, studio_workspace):
        return self.backend.artifact_dir(self.slot(studio_workspace))/'setup.json'
    def stored_setup(self, studio_workspace):
        """The setup this workspace is sliced for, as slice_open recorded it; None when it has none."""
        try: value=json.loads(self._setup_file(studio_workspace).read_text())
        except (OSError,ValueError): return None
        return value if isinstance(value,dict) else None
    def stored_numbers(self, studio_workspace):
        """Which filament number each source of the stored setup holds, when it is not simply their order; else None."""
        try: value=json.loads(self._setup_file(studio_workspace).with_name('setup.numbers').read_text())
        except (OSError,ValueError): return None
        return value if isinstance(value,dict) else None
    def store_setup(self, studio_workspace, setup, numbers=None):
        path=self._setup_file(studio_workspace); path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        # The numbers go first: a stop between the two leaves the old setup with numbers that still name its kept sources.
        if numbers is not None:
            temporary=path.with_name('numbers.'+secrets.token_hex(8)+'.tmp')
            temporary.write_text(json.dumps(numbers)); os.replace(temporary,path.with_name('setup.numbers'))
        temporary=path.with_name('setup.'+secrets.token_hex(8)+'.tmp')
        temporary.write_text(json.dumps(setup)); os.replace(temporary,path)
        try: os.unlink(self._pending_file(studio_workspace))
        except FileNotFoundError: pass
        self.clear_move(studio_workspace)
    def _move_file(self, studio_workspace):
        return self._setup_file(studio_workspace).with_name('setup.move')
    def stored_move(self, studio_workspace):
        """What a move to another printer that did not finish must still carry over: which filament each object used and
        what those filaments were. None when no move is under way."""
        try: value=json.loads(self._move_file(studio_workspace).read_text())
        except (OSError,ValueError): return None
        return value if isinstance(value,dict) else None
    def store_move(self, studio_workspace, record):
        path=self._move_file(studio_workspace); path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        temporary=path.with_name('move.'+secrets.token_hex(8)+'.tmp')
        temporary.write_text(json.dumps(record)); os.replace(temporary,path)
    def clear_move(self, studio_workspace):
        try: os.unlink(self._move_file(studio_workspace))
        except FileNotFoundError: pass
    def _pending_file(self, studio_workspace):
        return self._setup_file(studio_workspace).with_name('setup.pending')
    def setup_pending(self, studio_workspace):
        """The machine (preset, nozzle) of a setup that was started on this workspace and did not finish; None otherwise."""
        try: value=json.loads(self._pending_file(studio_workspace).read_text())
        except (OSError,ValueError): return None
        return value if isinstance(value,list) else None
    def mark_setup_pending(self, studio_workspace, machine):
        path=self._pending_file(studio_workspace); path.parent.mkdir(parents=True,exist_ok=True,mode=0o700); path.write_text(json.dumps(list(machine)))
    def has_checkpoint(self, studio_workspace):
        workspace_id=self.slot(studio_workspace)
        return bool(self.backend.exists(workspace_id) and self.backend.describe(workspace_id).get('has_checkpoint'))
    def is_open(self, studio_workspace):
        """True when the slicer is running on this workspace now."""
        workspace_id=self.slot(studio_workspace)
        with self.lock: return self.state=='active' and self.workspace_id is not None and secrets.compare_digest(workspace_id,self.workspace_id)
    def is_fresh(self, studio_workspace):
        """True for a workspace with no setup yet that the slicer has never checkpointed, or whose first setup did not finish."""
        if self.stored_setup(studio_workspace) is not None: return False
        return self.setup_pending(studio_workspace) is not None or not self.has_checkpoint(studio_workspace)
    def take_file(self, studio_workspace, path):
        """Copies a workspace file next to the open slicer workspace for Orca to open or import."""
        workspace_id=self.slot(studio_workspace)
        generation=self.authorize(workspace_id)
        try:
            try: return self._studio().copy_out(studio_workspace,path,self.backend.artifact_dir(workspace_id)/'inputs')
            except StudioError as exc: raise WorkspaceError(str(exc)) from exc
        finally: self.finish(generation)
    @staticmethod
    def _single_print_plate(path, source_plate_index):
        """Validate the selected source plate without renumbering Orca output."""
        archive_plate_index=source_plate_index+1
        expected_gcode=f'Metadata/plate_{archive_plate_index}.gcode'
        expected_metadata=f'Metadata/plate_{archive_plate_index}.json'
        try:
            with zipfile.ZipFile(path) as archive:
                names=archive.namelist()
                if len(names)!=len(set(names)): raise WorkspaceError('Orca export has duplicate archive paths')
                plates=[name for name in names if name.startswith('Metadata/plate_') and name.endswith('.gcode')]
                if plates!=[expected_gcode]:
                    raise WorkspaceError('Orca export did not contain exactly the requested source plate G-code')
                raw=archive.read(expected_metadata)
                metadata=json.loads(raw)
        except (OSError, KeyError, ValueError, zipfile.BadZipFile) as exc:
            raise WorkspaceError('Orca export is not a valid single-plate sliced 3MF') from exc
        ids=metadata.get('filament_ids') if isinstance(metadata,dict) else None
        if not isinstance(ids,list) or not ids or any(not isinstance(value,int) or isinstance(value,bool) or value<0 for value in ids):
            raise WorkspaceError('Orca export does not declare usable filament IDs for its plate')
        return ids
    def export_print_plates(self, studio_workspace, plates, export, remaining=None, name=None):
        """Export selected source plates separately, validate, then save each in the 3D Studio
        workspace's slice/ folder, where Print takes it from.

        ``export`` owns the native export-and-wait interaction.  It receives the
        generation so it cannot accidentally talk to a later GUI worker.
        """
        if not isinstance(plates,list) or not plates or len(plates)>32 or any(not isinstance(plate,int) or isinstance(plate,bool) or plate<0 for plate in plates) or len(set(plates))!=len(plates):
            raise WorkspaceError('plates must be a nonempty list of at most 32 unique zero-based plate indexes')
        studio=self._studio()
        if name is not None and (not isinstance(name,str) or not name.strip()): raise WorkspaceError('name must be a short plate name, like bracket')
        stem=safe_name(name.strip() if name else 'plate')
        try: studio.resolve(studio_workspace,'slice/'+stem+'-plate-1.gcode.3mf')
        except StudioError as exc: raise WorkspaceError(str(exc)) from exc
        workspace_id=self.slot(studio_workspace)
        with self.lock:
            if self.shutting_down or self.state!='active' or self.clock()>=min(self.idle,self.hard): raise WorkspaceError('workspace unavailable or expired')
            if not secrets.compare_digest(workspace_id,self.workspace_id): raise WorkspaceError('that workspace is not open in the slicer; call slice_open first')
            if self.active: raise WorkspaceError('workspace has in-flight calls')
            gen=self.generation; self.state='exporting'
        published=[]; failures=[]
        try:
            for offset,plate in enumerate(plates):
                filename=f'print-plate-{plate + 1}-{secrets.token_hex(8)}.gcode.3mf'
                artifact=self.backend.artifact_dir(workspace_id)/filename
                def settled(what):
                    # A probe that fails leaves Orca's state unknown, the same as one
                    # that sees work still running: stop, keeping earlier receipts.
                    # `remaining` gives the seconds left of the caller's whole request, which the probes must fit in.
                    left=remaining() if remaining else None
                    if left is not None and left<1: raise _ExportUnsettled('composite export request deadline reached')
                    try: idle=self.backend.publication_idle(gen,**({'timeout':left} if left is not None else {}))
                    except (OSError, RuntimeError, ValueError) as exc: raise _ExportUnsettled(f'could not check that Orca settled: {exc}') from exc
                    if not idle: raise _ExportUnsettled(what)
                try:
                    settled('workspace has jobs or dialogs')
                    export(gen,plate,str(artifact))
                    settled('Orca export has jobs or dialogs')
                    self._single_print_plate(artifact,plate)
                    def commit(action):
                        with self.lock:
                            if self.shutting_down or self.state!='exporting' or self.generation!=gen or self.clock()>=min(self.idle,self.hard): raise WorkspaceError('workspace expired or revoked during export')
                            action()
                    # Orca keeps the original Metadata/plate_N numbering even
                    # when exporting one plate. This is the zero-based value
                    # accepted by the Print app's inspect_print_file.
                    saved={}
                    def save(): saved.update(studio.add_slice(studio_workspace,f'{stem}-plate-{plate + 1}.gcode.3mf',str(artifact),{'app':'slice','plate':plate+1}))
                    try: commit(save)
                    except StudioError as exc: raise WorkspaceError(str(exc)) from exc
                    finally:
                        try: os.unlink(artifact)
                        except FileNotFoundError: pass
                    published.append(dict(saved,source_plate_index=plate,artifact_plate_index=plate))
                except _ExportUnsettled as exc:
                    failures.append({'source_plate_index':plate,'error':str(exc)})
                    for skipped in plates[offset+1:]:
                        failures.append({'source_plate_index':skipped,'error':'not attempted because Orca did not settle after an earlier export'})
                    break
                except (OSError, ValueError, WorkspaceError) as exc:
                    failures.append({'source_plate_index':plate,'error':str(exc)})
            return {'workspace':studio_workspace,'plates':published,'failures':failures}
        finally:
            with self.lock:
                if self.generation==gen and self.state=='exporting': self.state='active'
    def save_project(self, studio_workspace, save, name=None):
        """Save the open project and keep a copy in the 3D Studio workspace's slice/ folder.

        ``save`` owns the native save-and-wait interaction, as ``export`` does for plates."""
        studio=self._studio()
        if name is not None and (not isinstance(name,str) or not name.strip()): raise WorkspaceError('name must be a short project name, like bracket')
        stem=safe_name(name.strip() if name else 'project')
        try: studio.resolve(studio_workspace,'slice/'+stem+'.3mf')
        except StudioError as exc: raise WorkspaceError(str(exc)) from exc
        workspace_id=self.slot(studio_workspace)
        with self.lock:
            if self.shutting_down or self.state!='active' or self.clock()>=min(self.idle,self.hard): raise WorkspaceError('workspace unavailable or expired')
            if not secrets.compare_digest(workspace_id,self.workspace_id): raise WorkspaceError('that workspace is not open in the slicer; call slice_open first')
            if self.active: raise WorkspaceError('workspace has in-flight calls')
            gen=self.generation; self.state='exporting'
        artifact=self.backend.artifact_dir(workspace_id)/f'project-{secrets.token_hex(8)}.3mf'
        try:
            try: save(gen,str(artifact))
            except _ExportUnsettled as exc: raise WorkspaceError(f'the project was not saved: {exc}') from exc
            with self.lock:
                if self.shutting_down or self.state!='exporting' or self.generation!=gen or self.clock()>=min(self.idle,self.hard): raise WorkspaceError('workspace expired or revoked during the save')
                try: saved=studio.add_slice(studio_workspace,stem+'.3mf',str(artifact),{'app':'slice','project':True})
                except (StudioError,OSError) as exc: raise WorkspaceError(f'the project was not saved: {exc}') from exc
            return dict(saved,workspace=studio_workspace)
        finally:
            try: os.unlink(artifact)
            except FileNotFoundError: pass
            with self.lock:
                if self.generation==gen and self.state=='exporting': self.state='active'
    def open(self, workspace_id, printer_model=None, nozzle=None):
        printer=orca_printer(printer_model,nozzle)
        with self.lock:
            if self.shutting_down: raise WorkspaceError('server shutting down')
            if self.state!='idle': raise WorkspaceError('worker busy')
            if not isinstance(workspace_id,str) or not self.backend.exists(workspace_id): raise WorkspaceError('the slicer has not opened that workspace yet; call slice_open')
            if not self.backend.can_open(workspace_id): raise WorkspaceError('workspace requires recovery; verified checkpoint unavailable')
            self.state='starting'; self.generation+=1; gen=self.generation; self.workspace_id=workspace_id
        try: self.backend.start(gen,secrets.token_hex(32),workspace_id,**({'printer':printer} if printer else {}))
        except BaseException:
            with self.lock: self.state='settling'; self.workspace_id=None
            stopped=False
            try: stopped=self.backend.stop(gen)
            finally:
                with self.lock: self.state='idle' if stopped else 'stopping'
            raise
        with self.lock:
            now=self.clock(); self.hard=now+self.hard_seconds; self.idle=min(now+self.idle_seconds,self.hard); self.state='active'
            return {'workspace_id':workspace_id,'idle_expires_in':self.idle_seconds,'hard_expires_in':self.hard_seconds}
    def status(self, workspace_id=None):
        with self.lock:
            if workspace_id is not None and (not isinstance(workspace_id,str) or not self.backend.exists(workspace_id)): raise WorkspaceError('the slicer has not opened that workspace yet; call slice_open')
            if self.state=='active':
                result={'busy':True,'expires_in':max(0,min(self.idle,self.hard)-self.clock())}
                if workspace_id is not None:
                    result['active']=secrets.compare_digest(workspace_id,self.workspace_id)
                    result.update(self.backend.describe(workspace_id))
                return result
            result={'busy':self.state!='idle','state':self.state,'active':False}
            if workspace_id is not None: result.update(self.backend.describe(workspace_id))
            return result
    def authorize(self, workspace_id):
        with self.lock:
            now=self.clock()
            if self.shutting_down: raise WorkspaceError('server shutting down')
            if self.state!='active' or now>=min(self.idle,self.hard): raise WorkspaceError('workspace worker unavailable or expired')
            if not isinstance(workspace_id,str) or not secrets.compare_digest(workspace_id,self.workspace_id): raise WorkspaceError('invalid workspace ID')
            self.idle=min(now+self.idle_seconds,self.hard); self.active+=1
            return self.generation
    def finish(self,generation):
        with self.lock:
            if generation==self.generation and self.active>0: self.active-=1
    def close(self,workspace_id=None,expired=False):
        with self.lock:
            if self.state!='active': raise WorkspaceError('workspace not active')
            if expired and self.clock()<min(self.idle,self.hard): raise WorkspaceError('workspace renewed')
            if not expired and (not isinstance(workspace_id,str) or not secrets.compare_digest(workspace_id,self.workspace_id)): raise WorkspaceError('invalid workspace ID')
            gen=self.generation; can_checkpoint=not expired and self.active==0
            self.state='settling'; self.workspace_id=None
        stopped=False
        try:
            checkpointed=self.backend.checkpoint(gen) if can_checkpoint else False
            stopped=self.backend.stop(gen)
            checkpointed=bool(checkpointed and stopped and self.backend.commit_checkpoint(gen))
            result={'closed':bool(stopped),'checkpointed':bool(checkpointed)}
            # Only work that was not checkpointed has an outcome nobody can vouch for.
            if not checkpointed: result.update(unfinished_outcome='unknown',note='The slicer was closed without a checkpoint, so work since the last one may be lost; check before repeating it.')
            return result
        finally:
            with self.lock:
                if self.generation==gen:
                    self.state='idle' if stopped else 'stopping'
                    if stopped: self.active=0
    def expire_if_due(self):
        with self.lock: expired=self.state=='active' and self.clock()>=min(self.idle,self.hard)
        if expired:
            try: return self.close(expired=True)
            except WorkspaceError: pass
        return None
    def retry_stop(self):
        with self.lock:
            if self.state!='stopping': return self.state=='idle'
            gen=self.generation; self.state='settling'
        stopped=False
        try:
            stopped=self.backend.stop(gen)
            return bool(stopped)
        finally:
            with self.lock:
                if self.generation==gen:
                    self.state='idle' if stopped else 'stopping'
                    if stopped: self.active=0
    def shutdown(self):
        # A starting or settling operation remains its own lifecycle owner.
        # Wait for it to relinquish ownership before attempting cleanup.
        with self.lock: self.shutting_down=True
        while True:
            with self.lock:
                state=self.state; workspace_id=self.workspace_id; storage_active=self.storage_active
            if state=='idle':
                if not storage_active: return True
                time.sleep(.05)
            if state=='active':
                try: self.close(workspace_id)
                except WorkspaceError: pass
            elif state=='stopping':
                if not self.retry_stop(): return False
            else: time.sleep(.05)

def shutdown_or_exit(workspace, server, timeout=15, exit_process=os._exit):
    outcome=[]
    def settle():
        try: outcome.append(workspace.shutdown())
        except BaseException: outcome.append(False)
    thread=threading.Thread(target=settle,daemon=True); thread.start(); thread.join(timeout)
    if thread.is_alive() or outcome != [True]:
        # Do not close the listener or release its flock while a lifecycle
        # owner may still be running. Process exit releases it atomically.
        exit_process(1)
        return False
    if server: server.server_close()
    return True
