"""Durable opaque workspace resources sharing one bounded Orca worker."""
import secrets
import os
import threading
import time
import json
import zipfile
from pathlib import Path

# The printer service's model ids (list_configured_printers) and the Orca BBL models they slice for.
ORCA_MODELS={'a1':'Bambu Lab A1','a1mini':'Bambu Lab A1 mini','h2c':'Bambu Lab H2C','h2d':'Bambu Lab H2D','h2dpro':'Bambu Lab H2D Pro',
             'h2s':'Bambu Lab H2S','p1p':'Bambu Lab P1P','p1s':'Bambu Lab P1S','p2s':'Bambu Lab P2S','x1c':'Bambu Lab X1 Carbon',
             'x1e':'Bambu Lab X1E','x2d':'Bambu Lab X2D'}
NOZZLES=('0.2','0.4','0.6','0.8')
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
    def __init__(self, backend, idle_seconds=900, hard_seconds=14400, clock=time.monotonic, export_store=None):
        if not 1 <= idle_seconds <= hard_seconds <= 86400: raise ValueError('invalid workspace deadlines')
        self.backend, self.idle_seconds, self.hard_seconds, self.clock = backend, idle_seconds, hard_seconds, clock
        self.export_store=export_store
        self.lock=threading.RLock(); self.state='idle'; self.generation=0; self.workspace_id=None; self.active=0; self.shutting_down=False; self.storage_active=0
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
    def publish_file(self, workspace_id, relative_path):
        with self.lock:
            if self.shutting_down or self.state!='active' or self.clock()>=min(self.idle,self.hard): raise WorkspaceError('workspace unavailable or expired')
            if not isinstance(workspace_id,str) or not secrets.compare_digest(workspace_id,self.workspace_id): raise WorkspaceError('invalid workspace ID')
            if self.active: raise WorkspaceError('workspace has in-flight calls')
            if self.export_store is None: raise WorkspaceError('export sharing is not configured')
            gen=self.generation; self.state='publishing'
        try:
            if not self.backend.publication_idle(gen): raise WorkspaceError('workspace has jobs or dialogs')
            def commit(action):
                with self.lock:
                    if self.shutting_down or self.state!='publishing' or self.generation!=gen or self.clock()>=min(self.idle,self.hard): raise WorkspaceError('workspace expired or revoked during publication')
                    action()
            try:
                return self.export_store.publish(workspace_id,relative_path,commit)
            except FileNotFoundError as exc:
                raise WorkspaceError('Export artifact was not found. Export it first to /artifacts/<workspace_id>/<filename>, then pass only <filename> as relative_path.') from exc
        finally:
            with self.lock:
                if self.generation==gen and self.state=='publishing': self.state='active'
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
    def export_print_plates(self, workspace_id, plates, export, remaining=None):
        """Export selected source plates separately, validate, then publish each.

        ``export`` owns the native export-and-wait interaction.  It receives the
        generation so it cannot accidentally talk to a later GUI worker.
        """
        if not isinstance(plates,list) or not plates or len(plates)>32 or any(not isinstance(plate,int) or isinstance(plate,bool) or plate<0 for plate in plates) or len(set(plates))!=len(plates):
            raise WorkspaceError('plates must be a nonempty list of at most 32 unique zero-based plate indexes')
        with self.lock:
            if self.shutting_down or self.state!='active' or self.clock()>=min(self.idle,self.hard): raise WorkspaceError('workspace unavailable or expired')
            if not isinstance(workspace_id,str) or not secrets.compare_digest(workspace_id,self.workspace_id): raise WorkspaceError('invalid workspace ID')
            if self.active: raise WorkspaceError('workspace has in-flight calls')
            if self.export_store is None: raise WorkspaceError('export sharing is not configured')
            gen=self.generation; self.state='exporting'
        published=[]; failures=[]
        try:
            for offset,plate in enumerate(plates):
                filename=f'print-plate-{plate + 1}-{secrets.token_hex(8)}.gcode.3mf'
                artifact=self.export_store.artifacts/workspace_id/filename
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
                    receipt=self.export_store.publish(workspace_id,filename,commit)
                    # Orca keeps the original Metadata/plate_N numbering even
                    # when exporting one plate. This is the zero-based value
                    # accepted by the printer service's inspect_print_file.
                    published.append({'source_plate_index':plate,'artifact_plate_index':plate,'receipt':receipt})
                except _ExportUnsettled as exc:
                    failures.append({'source_plate_index':plate,'error':str(exc)})
                    for skipped in plates[offset+1:]:
                        failures.append({'source_plate_index':skipped,'error':'not attempted because Orca did not settle after an earlier export'})
                    break
                except (OSError, ValueError, WorkspaceError) as exc:
                    failures.append({'source_plate_index':plate,'error':str(exc)})
            return {'workspace_id':workspace_id,'exports':published,'failures':failures}
        finally:
            with self.lock:
                if self.generation==gen and self.state=='exporting': self.state='active'
    def export_delete(self, workspace_id, export_id, sha256):
        with self.lock:
            if self.shutting_down: raise WorkspaceError('server shutting down')
            if not isinstance(workspace_id,str) or not self.backend.exists(workspace_id): raise WorkspaceError('unknown workspace; use workspace_attach for a common ID')
            if self.export_store is None: raise WorkspaceError('export sharing is not configured')
            self.storage_active+=1
        try: return self.export_store.delete(workspace_id,export_id,sha256)
        finally:
            with self.lock: self.storage_active-=1
    def open(self, workspace_id, printer_model=None, nozzle=None):
        printer=orca_printer(printer_model,nozzle)
        with self.lock:
            if self.shutting_down: raise WorkspaceError('server shutting down')
            if self.state!='idle': raise WorkspaceError('worker busy')
            if not isinstance(workspace_id,str) or not self.backend.exists(workspace_id): raise WorkspaceError('unknown workspace; use workspace_attach for a common ID')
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
            if workspace_id is not None and (not isinstance(workspace_id,str) or not self.backend.exists(workspace_id)): raise WorkspaceError('unknown workspace; use workspace_attach for a common ID')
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
            return {'closed':bool(stopped),'checkpointed':bool(checkpointed),'unfinished_outcome':'unknown'}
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
