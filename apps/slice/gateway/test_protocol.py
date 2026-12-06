import json
import tempfile
import unittest
from pathlib import Path
from print_client import PrintUnavailable
from protocol import HIDDEN_NATIVE, Router
from studio_store import StudioStore
from test_studio import make_workspace
from workspace import Workspace
WS='bracket-7k2p'
class Backend:
    def __init__(self, artifacts=None): self.ids=set(); self.artifacts=artifacts
    def artifact_dir(self,i): return Path(self.artifacts)/i
    def create(self,i): self.ids.add(i)
    def attach(self,i):
        created=i not in self.ids; self.ids.add(i); return created
    def exists(self,i): return i in self.ids
    def can_open(self,i): return i in self.ids
    def describe(self,i): return {'recovery_required':False,'has_checkpoint':False}
    def start(self,g,t,i,printer=None): self.token=t; self.printer=printer
    def checkpoint(self,g): return False
    def commit_checkpoint(self,g): return False
    def stop(self,g): return True
    def publication_idle(self,g,timeout=30): return True

class ExportWorkspace:
    def export_print_plates(self,workspace,plates,export,remaining=None,name=None):
        export(9,plates[0],'/artifacts/x/generated.gcode.3mf')
        return {'workspace':workspace,'plates':[{'path':'slice/plate-plate-3.gcode.3mf','sha256':'ab','size_bytes':9,'source_plate_index':plates[0],'artifact_plate_index':plates[0]}],'failures':[{'source_plate_index':4,'error':'not sliced'}]}
    def __init__(self,setup=None): self.setup=setup
    def stored_setup(self,workspace): return self.setup
    def stored_numbers(self,workspace): return None
    def save_project(self,workspace,save,name=None):
        save(9,'/artifacts/x/project.3mf')
        return {'workspace':workspace,'path':'slice/'+(name or 'project')+'.3mf','sha256':'cd','size_bytes':5}
class Print:
    def __init__(self,reply): self.reply=reply; self.calls=[]
    def call(self,tool,arguments):
        self.calls.append((tool,arguments))
        if isinstance(self.reply,Exception): raise self.reply
        return self.reply
class Tests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); base=Path(self.temp.name)
        self.studio_root=base/'workspaces'; self.folder=make_workspace(self.studio_root,WS)
        self.w=Workspace(Backend(base/'art'),studio=StudioStore(self.studio_root)); self.sent=[]
        native=[{'name':'slice','inputSchema':{'type':'object','properties':{}}},{'name':'print_start','inputSchema':{'type':'object','properties':{}}},{'name':'tool_call','inputSchema':{'type':'object','properties':{}}}]
        cache={('tools/list',False):{'tools':native},('initialize',False):{'instructions':'native'},('server/discover',True):{'instructions':'native'},('tools/list',True):{'tools':native}}
        self.r=Router(self.w,cache,lambda g,d,h:(self.sent.append((g,json.loads(d))) or (200,b'{}')),studio_root=self.studio_root)
    def tearDown(self): self.temp.cleanup()
    def text(self,name,arguments):
        result=self.call('tools/call',{'name':name,'arguments':arguments})[1]['result']
        return result,json.loads(result['content'][0]['text']) if not result.get('isError') else result['content'][0]['text']
    def call(self,method,params=None):
        status,body=self.r.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':method,'params':params or {}}).encode(),{})
        return status,json.loads(body)
    def test_catalog_takes_the_studio_workspace_and_offers_no_printing(self):
        for p in ({},{'_meta':{'io.modelcontextprotocol/protocolVersion':'2026-07-28'}}):
            tools=self.call('tools/list',p)[1]['result']['tools']
            names=[tool['name'] for tool in tools]
            self.assertEqual(names,['slice','tool_call','slice_open','slice_status','slice_take_file','slice_ready_plates','slice_set_setup','slice_assign','slice_recipes','slice_recipe','slice_add_models','slice_save_project','slice_close'])
            self.assertIn('workspace',tools[0]['inputSchema']['required'])
            self.assertFalse(any(name.startswith('workspace_') for name in names))
            composite=next(tool for tool in tools if tool['name']=='slice_ready_plates')
            self.assertEqual(composite['inputSchema']['properties']['plates']['items']['minimum'],1)
        self.assertTrue({'print_start','printer_send','print_stop'}<=HIDDEN_NATIVE)
    def test_raw_setup_tools_leave_the_list_but_still_run(self):
        native=[{'name':name,'inputSchema':{'type':'object','properties':{}}} for name in ('filament_add','filament_list','preset_select','project_export','project_save','tool_call')]
        self.r.cache[('tools/list',False)]={'tools':native}
        names=[tool['name'] for tool in self.call('tools/list')[1]['result']['tools']]
        self.assertEqual(names[:3],['filament_list','preset_select','tool_call'])
        self.text('slice_open',{'workspace':WS})
        self.call('tools/call',{'name':'tool_call','arguments':{'workspace':WS,'tool':'filament_add','args':{}}})
        self.call('tools/call',{'name':'filament_add','arguments':{'workspace':WS}})
        self.call('tools/call',{'name':'preset_select','arguments':{'workspace':WS,'type':'process','name':'0.20mm Standard'}})
        self.assertEqual([item[1]['params']['name'] for item in self.sent],['tool_call','filament_add','preset_select'])
        result,message=self.text('preset_select',{'workspace':WS,'type':'printer','name':'Bambu Lab A1 0.4 nozzle'})
        self.assertTrue(result['isError']); self.assertIn('slice_set_setup',message); self.assertEqual(len(self.sent),3)
    def test_add_models_imports_workspace_files_and_answers_the_step_prompt(self):
        (self.folder/'design'/'bracket').mkdir(); (self.folder/'design'/'bracket'/'bracket.step').write_bytes(b'STEP'); (self.folder/'sources'/'a.stl').write_bytes(b'solid')
        sent=[]
        def forward(generation, data, headers):
            call=json.loads(data)['params']; sent.append((call['name'],call['arguments']))
            value={'ok':True}
            if call['name']=='project_import': value={'status':'blocked_by_dialog','job':'j3','dialogs':[{'title':'STEP file import parameters','message':'?','buttons':[{'label':'OK'},{'label':'Cancel'}]}]}
            if call['name']=='app_wait': value={'added':2,'objects':2,'names':['bracket.step','a.stl'],'plates':1,'opened':'models'}
            return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps(value)}]}}).encode()
        self.r.forward=forward
        self.text('slice_open',{'workspace':WS})
        result,added=self.text('slice_add_models',{'workspace':WS,'paths':['design/bracket/bracket.step','sources/a.stl']})
        self.assertFalse(result.get('isError'),added)
        self.assertEqual([added['added'],added['names'],[a['answer'] for a in added['answered']]],[2,['bracket.step','a.stl'],['OK']])
        files=sent[0][1]['paths']
        self.assertEqual([sent[0][0],sent[0][1]['silent'],[Path(f).name for f in files]],['project_import',True,['bracket.step','a.stl']])
        self.assertFalse(any(str(self.studio_root) in f for f in files))
        self.assertIn(('dialog_answer',{'button':'OK','dialog':{'title':'STEP file import parameters'}}),sent)
        for bad in ([],['../x.stl'],['sources/missing.stl'],'sources/a.stl'):
            self.assertTrue(self.text('slice_add_models',{'workspace':WS,'paths':bad})[0]['isError'],bad)
    def test_native_runs_only_on_the_open_studio_workspace(self):
        self.assertTrue(self.call('tools/call',{'name':'slice','arguments':{'workspace':WS}})[1]['result']['isError'])
        result,opened=self.text('slice_open',{'workspace':WS,'printer_model':'a1'})
        self.assertEqual(opened['workspace'],WS); self.assertEqual(self.w.backend.printer,('Bambu Lab A1','0.4'))
        self.call('tools/call',{'name':'slice','arguments':{'workspace':WS,'plate':1}})
        self.assertEqual(self.sent[0][1]['params']['arguments'],{'plate':1})
        make_workspace(self.studio_root,'other-1234')
        self.assertTrue(self.call('tools/call',{'name':'slice','arguments':{'workspace':'other-1234'}})[1]['result']['isError'])
        result,status=self.text('slice_status',{'workspace':WS}); self.assertTrue(status['active']); self.assertEqual(status['workspace'],WS)
        self.text('slice_close',{'workspace':WS})
        self.assertTrue(self.call('tools/call',{'name':'slice','arguments':{'workspace':WS}})[1]['result']['isError'])
        self.assertEqual(len(self.sent),1)
    def test_unknown_workspace_is_refused(self):
        result,message=self.text('slice_open',{'workspace':'nope-1234'})
        self.assertTrue(result['isError']); self.assertIn('no workspace',message)
    def test_printing_and_shared_paths_never_reach_orca(self):
        self.text('slice_open',{'workspace':WS})
        for name,args in (('print_start',{}),('tool_call',{'tool':'printer_send'})):
            result,message=self.text(name,dict(args,workspace=WS))
            self.assertTrue(result['isError']); self.assertIn('Print app',message)
        root=str(self.studio_root)
        for path in (root+'/'+WS+'/slice/x.3mf', root.replace('/workspaces','//workspaces')+'/'+WS+'/sources/a.3mf',
                     root+'/../workspaces/'+WS+'/design/b.step', 'file://'+root+'/'+WS, root):
            result,message=self.text('slice',{'workspace':WS,'paths':[path],'overwrite':True})
            self.assertTrue(result['isError'],path); self.assertIn('slice_take_file',message)
        self.assertEqual(self.sent,[])
    def test_take_file_returns_a_private_copy(self):
        (self.folder/'design'/'bracket').mkdir(); (self.folder/'design'/'bracket'/'bracket.step').write_bytes(b'STEP')
        self.text('slice_open',{'workspace':WS})
        result,copy=self.text('slice_take_file',{'workspace':WS,'path':'design/bracket/bracket.step'})
        self.assertFalse(result.get('isError')); self.assertFalse(copy['file'].startswith(str(self.studio_root)))
        self.assertEqual(Path(copy['file']).read_bytes(),b'STEP')
    def test_instructions_teach_workflow(self):
        instructions=self.call('initialize')[1]['result']['instructions']
        self.assertTrue(instructions.startswith("3D Studio's Slice app"))
        for name in ('slice_open','slice_take_file','slice_add_models','slice_ready_plates','slice_close'): self.assertIn(name,instructions)
    def test_composite_export_uses_native_export_then_wait_with_native_headers(self):
        sent=[]
        def forward(generation,data,headers):
            request=json.loads(data); sent.append((generation,request,headers))
            name=request['params']['name']
            value={'path':request['params']['arguments']['path']} if name=='export' else {'satisfied':True}
            return 200,json.dumps({'jsonrpc':'2.0','id':1,'result':{'content':[{'type':'text','text':json.dumps(value)}]}}).encode()
        cache={('tools/list',False):{'tools':[]},('initialize',False):{'instructions':'native'},('server/discover',True):{'instructions':'native'},('tools/list',True):{'tools':[]}}
        router=Router(ExportWorkspace(),cache,forward)
        status,body=router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'slice_ready_plates','arguments':{'workspace':WS,'plates':[3]}}}).encode(),{'Mcp-Name':'slice_ready_plates'})
        result=json.loads(body)['result']; self.assertEqual(status,200); self.assertFalse(result.get('isError'))
        self.assertEqual([entry[1]['params']['name'] for entry in sent],['export','wait'])
        self.assertEqual(sent[0][1]['params']['arguments'],{'path':'/artifacts/x/generated.gcode.3mf','format':'sliced_3mf','plates':2,'overwrite':False})
        self.assertEqual(sent[1][1]['params']['arguments'],{'for':'idle','timeout_s':50})
        self.assertEqual([entry[2]['Mcp-Name'] for entry in sent],['export','wait'])
        self.assertEqual([entry[2]['X-Orca-Composite-Timeout-S'] for entry in sent],['105','105'])
    def ready(self,workspace,print_app,clock=None):
        def forward(generation,data,headers):
            request=json.loads(data); name=request['params']['name']
            value={'path':request['params']['arguments']['path']} if name in ('export','save_project') else {'satisfied':True}
            return 200,json.dumps({'jsonrpc':'2.0','id':1,'result':{'content':[{'type':'text','text':json.dumps(value)}]}}).encode()
        router=Router(workspace,{},forward,print_app=print_app,**({'clock':clock} if clock else {}))
        def call(name,arguments):
            status,body=router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':dict(arguments,workspace=WS)}}).encode(),{})
            result=json.loads(body)['result']; text=result['content'][0]['text']
            return text if result.get('isError') else json.loads(text)
        return call
    def test_ready_plates_has_print_check_each_saved_plate(self):
        check={'accepted':False,'reasons':[{'field':'build_plate','file':'smooth_pei','setup':['textured_pei'],'message':'X2D has no smooth plate.'}],'sliced_for':{'build_plate':'smooth_pei'},'differs_from_now':[]}
        print_app=Print(check)
        result=self.ready(ExportWorkspace({'printer':'X2D'}),print_app)('slice_ready_plates',{'plates':[3]})
        self.assertEqual(print_app.calls,[('plate_check',{'printer':'X2D','studio_workspace':WS,'studio_path':'slice/plate-plate-3.gcode.3mf','plate':3})])
        self.assertEqual(result['plates'],[{'plate':3,'path':'slice/plate-plate-3.gcode.3mf','sha256':'ab','size_bytes':9,'validated':True,'accepted':False,
            'reasons':check['reasons'],'sliced_for':{'build_plate':'smooth_pei'},'differs_from_now':[]}])
        self.assertEqual(result['failures'],[{'plate':5,'error':'not sliced'}])
        self.assertEqual(result['printer'],'X2D')
    def test_ready_plates_keeps_the_file_when_print_cannot_be_asked(self):
        for workspace,print_app,words in ((ExportWorkspace({'printer':'X2D'}),Print(PrintUnavailable('the Print app could not be reached')),'could not be reached'),
                                          (ExportWorkspace(None),Print({}),'without a setup'),(ExportWorkspace({'printer':'X2D'}),None,'not connected')):
            plate=self.ready(workspace,print_app)('slice_ready_plates',{'plates':[3]})['plates'][0]
            self.assertEqual((plate['path'],plate['validated']),('slice/plate-plate-3.gcode.3mf',False))
            self.assertIn(words,plate['note']); self.assertIn('plate_check',plate['note']); self.assertNotIn('accepted',plate)
        now=[0]; late=Print({'accepted':True})
        class Slow(ExportWorkspace):
            def export_print_plates(self,*args,**kwargs):
                result=super().export_print_plates(*args,**kwargs); now[0]=100; return result
        plate=self.ready(Slow({'printer':'X2D'}),late,clock=lambda: now[0])('slice_ready_plates',{'plates':[3]})['plates'][0]
        self.assertFalse(plate['validated']); self.assertEqual(late.calls,[])
    def test_ready_plates_counts_from_one_and_the_old_name_says_where_it_went(self):
        call=self.ready(ExportWorkspace({'printer':'X2D'}),Print({}))
        self.assertIn('from 1',call('slice_ready_plates',{'plates':[0]}))
        self.assertIn('slice_ready_plates',call('slice_export_plates',{'plates':[0]}))
    def test_save_project_keeps_the_project_in_the_workspace(self):
        result=self.ready(ExportWorkspace(),None)('slice_save_project',{'name':'bracket'})
        self.assertEqual(result['path'],'slice/bracket.3mf')
    def test_composite_deadline_never_starts_a_native_call_after_expiry(self):
        sent=[]
        router=Router(ExportWorkspace(),{},{lambda *args: sent.append(args)},clock=lambda:10)
        with self.assertRaisesRegex(Exception,'deadline'):
            router._native_result(1,{'id':1,'params':{}},{},'export',{},10)
        self.assertEqual(sent,[])
    def test_new_engine_translates_only_verified_cached_legacy_calls(self):
        sent=[]
        def forward(generation,data,headers):
            sent.append((json.loads(data),headers)); return 200,b'{}'
        tools=['app_wait','app_state','project_save','project_open','project_export','plate_slice','plate_slice_stats']
        cache={('tools/list',False):{'tools':[{'name':name,'inputSchema':{'type':'object','properties':{}}} for name in tools]},('initialize',False):{'instructions':'native'},('server/discover',True):{'instructions':'native'},('tools/list',True):{'tools':[]}}
        router=Router(self.w,cache,forward); self.w.open_studio(WS)
        calls=[
            ('wait',{'for':'idle','timeout_s':0},'app_wait',{'for':'idle','timeout_s':0}),
            ('get_app_state',{},'app_state',{}),
            ('save_project',{'path':'/x.3mf','overwrite':False},'project_save',{'path':'/x.3mf','overwrite':False}),
            ('open_files',{'paths':['/x.3mf'],'as':'project','discard_changes':True},'project_open',{'path':'/x.3mf','discard_changes':True}),
            ('export',{'path':'/x.gcode.3mf','format':'sliced_3mf','plates':0,'overwrite':False},'project_export',{'path':'/x.gcode.3mf','format':'sliced_3mf','plates':0,'overwrite':False}),
            ('slice',{'plate':1,'preview':True},'plate_slice',{'plates':1,'preview':True}),
            ('get_slice_stats',{'plate':1},'plate_slice_stats',{'plate':1}),
        ]
        for name,args,expected_name,expected_args in calls:
            router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':dict(args,workspace=WS)}}).encode(),{'Mcp-Method':'tools/call','Mcp-Name':name})
            request,headers=sent.pop(0)
            self.assertEqual(request['params']['name'],expected_name)
            self.assertEqual(request['params']['arguments'],expected_args)
            self.assertEqual(headers['Mcp-Name'],expected_name)
        # A multi-file request had no equivalent in project_open, so it is not
        # silently changed into one-file semantics.
        router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'open_files','arguments':{'workspace':WS,'paths':['/a.3mf','/b.3mf']}}}).encode(),{})
        self.assertEqual(sent.pop(0)[0]['params']['name'],'open_files')
        # Omitted legacy `as` could have meant an automatic mesh import, so it
        # must not be treated as a project open.
        router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'open_files','arguments':{'workspace':WS,'paths':['/a.3mf']}}}).encode(),{})
        self.assertEqual(sent.pop(0)[0]['params']['name'],'open_files')
    def test_new_engine_composite_uses_renamed_native_tools(self):
        sent=[]
        def forward(generation,data,headers):
            request=json.loads(data); sent.append((request,headers))
            name=request['params']['name']; value={'path':request['params']['arguments']['path']} if name=='project_export' else {'satisfied':True}
            return 200,json.dumps({'jsonrpc':'2.0','id':1,'result':{'content':[{'type':'text','text':json.dumps(value)}]}}).encode()
        names=['project_export','app_wait']
        cache={('tools/list',False):{'tools':[{'name':name,'inputSchema':{'type':'object','properties':{}}} for name in names]},('initialize',False):{'instructions':'native'},('server/discover',True):{'instructions':'native'},('tools/list',True):{'tools':[]}}
        router=Router(ExportWorkspace(),cache,forward)
        status,body=router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'slice_ready_plates','arguments':{'workspace':WS,'plates':[3]}}}).encode(),{})
        self.assertEqual(status,200); self.assertFalse(json.loads(body)['result'].get('isError'))
        self.assertEqual([item[0]['params']['name'] for item in sent],['project_export','app_wait'])
if __name__=='__main__': unittest.main()
