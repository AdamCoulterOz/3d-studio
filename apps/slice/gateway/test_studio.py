"""Slice on 3D Studio workspaces: the store, the per-workspace slicer, and plate export into slice/."""
import hashlib
import json
import os
import tempfile
import threading
import time
import unittest
import zipfile
from pathlib import Path
from orca_backend import OrcaBackend
from studio_store import StudioError, StudioStore, check_path, safe_name
from workspace import Workspace, WorkspaceError

def make_workspace(root, wid='bracket-7k2p'):
    folder=Path(root)/wid; folder.mkdir(parents=True)
    (folder/'workspace.json').write_text(json.dumps({'version':1,'id':wid,'name':'Bracket'}))
    for name in ('sources','design','slice'): (folder/name).mkdir()
    return folder

def log(folder):
    path=folder/'log.jsonl'
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.base=Path(self.temp.name)
        self.root=self.base/'workspaces'; self.folder=make_workspace(self.root)
        self.store=StudioStore(self.root)
    def tearDown(self): self.temp.cleanup()
    def src(self, data, name='in.bin'):
        path=self.base/name; path.write_bytes(data); return str(path)
    def test_paths_follow_the_contract(self):
        self.assertEqual(check_path('design/bracket/bracket.step'),['design','bracket','bracket.step'])
        for bad in ('', 'other/x', 'slice', 'slice/../x', 'slice/.hidden', 'slice//x', 'slice/a\\b', '/slice/x'):
            with self.assertRaises(StudioError, msg=bad): check_path(bad)
        self.assertEqual(safe_name('../../.evil\x00name.3mf'),'evilname.3mf')
    def test_unknown_or_bad_workspace_is_refused(self):
        for bad in ('Bracket','../x','nope-1','a'*49):
            with self.assertRaises(StudioError): self.store.check(bad)
        self.store.check('bracket-7k2p')
    def test_add_slice_writes_logs_dedupes_and_never_replaces(self):
        first=self.store.add_slice('bracket-7k2p','bracket-plate-1.gcode.3mf',self.src(b'one'),{'app':'slice','plate':1})
        self.assertEqual(first['path'],'slice/bracket-plate-1.gcode.3mf')
        self.assertEqual(first['sha256'],hashlib.sha256(b'one').hexdigest())
        same=self.store.add_slice('bracket-7k2p','other.gcode.3mf',self.src(b'one'))
        self.assertEqual(same,{'path':first['path'],'size_bytes':3,'sha256':first['sha256'],'existing':True})
        second=self.store.add_slice('bracket-7k2p','bracket-plate-1.gcode.3mf',self.src(b'two'))
        self.assertEqual(second['path'],'slice/bracket-plate-1-2.gcode.3mf')
        self.assertEqual((self.folder/first['path']).read_bytes(),b'one')
        entries=log(self.folder)
        self.assertEqual([(e['app'],e['action'],e['path'],e['sha256']) for e in entries],
                         [('slice','add',first['path'],first['sha256']),('slice','add',second['path'],second['sha256'])])
        self.assertEqual(entries[0]['source'],{'app':'slice','plate':1})
        self.assertFalse([p for p in (self.folder/'slice').iterdir() if p.name.startswith('.')])
    def test_add_slice_refuses_empty_and_oversized_plates(self):
        small=StudioStore(self.root,max_bytes=4)
        with self.assertRaises(StudioError): small.add_slice('bracket-7k2p','a.gcode.3mf',self.src(b''))
        with self.assertRaises(StudioError): small.add_slice('bracket-7k2p','a.gcode.3mf',self.src(b'12345'))
        self.assertEqual(list((self.folder/'slice').iterdir()),[])
    def test_links_are_refused(self):
        (self.folder/'design'/'real.stl').write_bytes(b'solid')
        os.symlink(self.folder/'design'/'real.stl',self.folder/'design'/'link.stl')
        with self.assertRaises(StudioError): self.store.copy_out('bracket-7k2p','design/link.stl',self.base/'copies')
        os.rmdir(self.folder/'slice'); os.symlink(self.base,self.folder/'slice')
        with self.assertRaises(StudioError): self.store.add_slice('bracket-7k2p','a.gcode.3mf',self.src(b'x'))
    def test_copy_out_copies_and_reuses(self):
        (self.folder/'design'/'bracket').mkdir(); (self.folder/'design'/'bracket'/'bracket.step').write_bytes(b'STEP')
        copy=self.store.copy_out('bracket-7k2p','design/bracket/bracket.step',self.base/'copies')
        self.assertEqual(Path(copy['file']).read_bytes(),b'STEP')
        self.assertEqual(copy['sha256'],hashlib.sha256(b'STEP').hexdigest())
        self.assertTrue(copy['file'].startswith(str(self.base/'copies')))
        self.assertEqual(self.store.copy_out('bracket-7k2p','design/bracket/bracket.step',self.base/'copies')['file'],copy['file'])
        Path(copy['file']).write_bytes(b'EDITED IN ORCA')
        fresh=self.store.copy_out('bracket-7k2p','design/bracket/bracket.step',self.base/'copies')
        self.assertNotEqual(fresh['file'],copy['file']); self.assertEqual(Path(fresh['file']).read_bytes(),b'STEP')
        self.assertEqual(Path(copy['file']).read_bytes(),b'EDITED IN ORCA')
        with self.assertRaises(StudioError): self.store.copy_out('bracket-7k2p','sources/missing.stl',self.base/'copies')

class SlicerTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.base=Path(self.temp.name)
        self.studio_root=self.base/'workspaces'; self.folder=make_workspace(self.studio_root)
        self.art=self.base/'art'; self.art.mkdir(); self.root=self.base/'root'
        self.backend=OrcaBackend(self.root,artifact_root=self.art)
        self.w=Workspace(self.backend,studio=StudioStore(self.studio_root))
        self.wid=Workspace.slot('bracket-7k2p'); self.w.attach(self.wid)
    def tearDown(self): self.temp.cleanup()
    def _active(self):
        self.w.state='active'; self.w.workspace_id=self.wid; self.w.generation=1; self.w.idle=self.w.hard=100; self.w.clock=lambda:0
        self.backend.publication_idle=lambda gen,**_: True
    @staticmethod
    def _write_plate(path, source_plate_index=0, ids=(0,), extra_metadata=False):
        with zipfile.ZipFile(path,'w') as archive:
            number=source_plate_index+1
            archive.writestr(f'Metadata/plate_{number}.gcode',f'; plate {number}\n')
            archive.writestr(f'Metadata/plate_{number}.json',json.dumps({'filament_ids':list(ids)}))
            if extra_metadata and source_plate_index:
                archive.writestr('Metadata/plate_1.json',json.dumps({'filament_ids':[]}))
    def test_slot_is_a_stable_private_id(self):
        self.assertRegex(self.wid,r'^[A-Za-z0-9_-]{43}$')
        self.assertEqual(Workspace.slot('bracket-7k2p'),self.wid)
        self.assertNotEqual(Workspace.slot('bracket-7k2q'),self.wid)
        with self.assertRaises(WorkspaceError): Workspace.slot(None)
    def test_open_studio_refuses_an_unknown_workspace_without_creating_anything(self):
        with self.assertRaises(WorkspaceError): self.w.open_studio('nope-1234')
        self.assertFalse((self.root/'workspaces'/Workspace.slot('nope-1234')).exists())
        self.assertIsNone(self.backend.current)
    def test_a_busy_slicer_says_which_workspace_it_holds(self):
        make_workspace(self.studio_root,'other-1234'); self._active()
        with self.assertRaisesRegex(WorkspaceError,'another workspace is open now'): self.w.open_studio('other-1234')
        self.w.open_name='bracket-7k2p'
        with self.assertRaises(WorkspaceError) as caught: self.w.open_studio('other-1234')
        self.assertIn('bracket-7k2p is open now',str(caught.exception)); self.assertIn('slice_close',str(caught.exception))
    def test_attach_is_cold_idempotent(self):
        self.assertFalse(self.w.attach(self.wid)['created']); self.assertIsNone(self.backend.current)
        self.assertEqual(self.w.status(self.wid)['state'],'idle')
    def test_take_file_copies_next_to_the_open_workspace(self):
        (self.folder/'sources'/'stand.stl').write_bytes(b'solid stand')
        with self.assertRaises(WorkspaceError): self.w.take_file('bracket-7k2p','sources/stand.stl')
        self._active()
        copy=self.w.take_file('bracket-7k2p','sources/stand.stl')
        self.assertTrue(copy['file'].startswith(str(self.art/self.wid/'inputs')))
        self.assertEqual(Path(copy['file']).read_bytes(),b'solid stand')
        self.assertEqual(self.w.active,0)
        with self.assertRaises(WorkspaceError): self.w.take_file('other-1234','sources/stand.stl')
    def test_save_project_adds_a_new_file_and_never_replaces_one(self):
        self._active(); body=[b'project one']
        def save(generation,path): Path(path).write_bytes(body[0])
        first=self.w.save_project('bracket-7k2p',save,name='bracket')
        self.assertEqual(first['path'],'slice/bracket.3mf')
        self.assertTrue(self.w.save_project('bracket-7k2p',save,name='bracket')['existing'])
        body[0]=b'project two'
        self.assertEqual(self.w.save_project('bracket-7k2p',save,name='bracket')['path'],'slice/bracket-2.3mf')
        self.assertEqual((self.folder/'slice'/'bracket.3mf').read_bytes(),b'project one')
        self.assertEqual([p.name for p in (self.art/self.wid).iterdir()],[]); self.assertEqual(self.w.state,'active')
        with self.assertRaises(WorkspaceError): self.w.save_project('other-1234',save)
    def test_export_saves_each_plate_in_slice_and_logs_it(self):
        self._active(); calls=[]
        def export(generation,plate,path):
            calls.append((generation,plate)); self.assertTrue(path.startswith(str(self.art/self.wid)))
            self._write_plate(path,plate,(plate,),extra_metadata=True)
        result=self.w.export_print_plates('bracket-7k2p',[0,2],export,name='bracket')
        self.assertEqual(result['failures'],[])
        self.assertEqual([p['path'] for p in result['plates']],['slice/bracket-plate-1.gcode.3mf','slice/bracket-plate-3.gcode.3mf'])
        self.assertEqual([p['artifact_plate_index'] for p in result['plates']],[0,2])
        self.assertEqual(calls,[(1,0),(1,2)])
        for plate in result['plates']:
            self.assertEqual(hashlib.sha256((self.folder/plate['path']).read_bytes()).hexdigest(),plate['sha256'])
        self.assertEqual([e['path'] for e in log(self.folder)],[p['path'] for p in result['plates']])
        self.assertEqual([p.name for p in (self.art/self.wid).iterdir()],[])
        self.assertEqual(self.w.state,'active')
    def test_export_needs_the_open_workspace_and_a_real_one(self):
        self._active()
        with self.assertRaises(WorkspaceError): self.w.export_print_plates('nope-1234',[0],lambda *a: None)
        make_workspace(self.studio_root,'other-1234')
        with self.assertRaisesRegex(WorkspaceError,'slice_open'): self.w.export_print_plates('other-1234',[0],lambda *a: None)
        with self.assertRaises(WorkspaceError): self.w.export_print_plates('bracket-7k2p',[0,0],lambda *a: None)
    def test_export_returns_partial_results_for_bad_archives(self):
        self._active()
        def export(generation,plate,path): self._write_plate(path,plate if plate!=2 else 0,() if plate==1 else (0,),extra_metadata=True)
        result=self.w.export_print_plates('bracket-7k2p',[0,1,2],export)
        self.assertEqual([p['source_plate_index'] for p in result['plates']],[0])
        self.assertIn('filament IDs',result['failures'][0]['error'])
        self.assertIn('requested source plate G-code',result['failures'][1]['error'])
    def test_export_stops_after_orca_is_unsettled(self):
        self._active(); calls=[]; idle=iter((True,False))
        def export(generation,plate,path): calls.append(plate); self._write_plate(path,plate)
        self.backend.publication_idle=lambda gen,**_: next(idle)
        result=self.w.export_print_plates('bracket-7k2p',[0,1],export)
        self.assertEqual(result['plates'],[]); self.assertEqual(calls,[0])
        self.assertIn('not attempted',result['failures'][1]['error'])
    def test_idle_probes_fit_in_the_time_left_and_stop_at_the_deadline(self):
        self._active(); budgets=[]; left=iter((90,60,20,0.5))
        def export(generation,plate,path): self._write_plate(path,plate)
        def idle(gen,timeout=30): budgets.append(timeout); return True
        self.backend.publication_idle=idle
        result=self.w.export_print_plates('bracket-7k2p',[0,1],export,remaining=lambda: next(left))
        self.assertEqual(budgets,[90,60,20])
        self.assertEqual([p['source_plate_index'] for p in result['plates']],[0])
        self.assertIn('deadline',result['failures'][0]['error'])
    def test_export_owns_the_workspace_while_it_runs(self):
        self._active(); entered=threading.Event(); release=threading.Event(); results=[]
        def export(generation,plate,path):
            self._write_plate(path,plate); entered.set(); self.assertTrue(release.wait(3))
        thread=threading.Thread(target=lambda: results.append(self.w.export_print_plates('bracket-7k2p',[0],export)))
        thread.start(); self.assertTrue(entered.wait(2))
        with self.assertRaises(WorkspaceError): self.w.authorize(self.wid)
        with self.assertRaises(WorkspaceError): self.w.close(self.wid)
        release.set(); thread.join(3); self.assertFalse(thread.is_alive())
        self.assertEqual(len(results[0]['plates']),1); self.assertEqual(self.w.state,'active')
    def test_expiry_during_export_saves_nothing(self):
        self._active(); now=[0]; self.w.clock=lambda: now[0]
        def export(generation,plate,path): self._write_plate(path,plate); now[0]=100
        result=self.w.export_print_plates('bracket-7k2p',[0],export)
        self.assertEqual(result['plates'],[]); self.assertIn('expired',result['failures'][0]['error'])
        self.assertEqual(list((self.folder/'slice').iterdir()),[])
    def test_attach_rejects_bad_manifest_without_modification(self):
        manifest=self.root/'workspaces'/self.wid/'manifest.json'
        for raw in ('{}','{"state":"new","recovery_required":false}','{bad'):
            manifest.write_text(raw)
            with self.assertRaises(WorkspaceError): self.w.attach(self.wid)
            self.assertEqual(manifest.read_text(),raw)

if __name__=='__main__': unittest.main()
