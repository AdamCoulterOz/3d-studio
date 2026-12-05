import json
import unittest
from protocol import Router
from workspace import Workspace
class Backend:
    def __init__(self): self.ids=set()
    def create(self,i): self.ids.add(i)
    def attach(self,i):
        created=i not in self.ids; self.ids.add(i); return created
    def exists(self,i): return i in self.ids
    def can_open(self,i): return i in self.ids
    def describe(self,i): return {'recovery_required':False,'has_checkpoint':False}
    def start(self,g,t,i): self.token=t
    def checkpoint(self,g): return False
    def commit_checkpoint(self,g): return False
    def stop(self,g): return True
    def publication_idle(self,g,timeout=30): return True

class ExportWorkspace:
    def export_print_plates(self,workspace_id,plates,export,remaining=None):
        export(9,plates[0],'/artifacts/'+workspace_id+'/generated.gcode.3mf')
        return {'workspace_id':workspace_id,'exports':[{'source_plate_index':plates[0],'artifact_plate_index':plates[0],'receipt':{'export_id':'x'}}],'failures':[]}
class Tests(unittest.TestCase):
    def setUp(self):
        self.w=Workspace(Backend()); self.sent=[]
        cache={('tools/list',False):{'tools':[{'name':'slice','inputSchema':{'type':'object','properties':{}}}]},('initialize',False):{'instructions':'native'},('server/discover',True):{'instructions':'native'},('tools/list',True):{'tools':[{'name':'slice','inputSchema':{'type':'object','properties':{}}}]}}
        self.r=Router(self.w,cache,lambda g,d,h:(self.sent.append((g,json.loads(d))) or (200,b'{}')))
    def call(self,method,params=None):
        status,body=self.r.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':method,'params':params or {}}).encode(),{})
        return status,json.loads(body)
    def test_catalog_requires_lease_in_both_protocol_eras(self):
        for p in ({},{'_meta':{'io.modelcontextprotocol/protocolVersion':'2026-07-28'}}):
            r=self.call('tools/list',p)[1]['result']; self.assertIn('workspace_id',r['tools'][0]['inputSchema']['required']);self.assertEqual(r['tools'][1]['name'],'workspace_create')
    def test_native_cannot_run_without_owned_lease(self):
        self.assertTrue(self.call('tools/call',{'name':'slice','arguments':{}})[1]['result']['isError'])
        began=self.call('tools/call',{'name':'workspace_create','arguments':{}})[1]
        lease=json.loads(began['result']['content'][0]['text'])['workspace_id']
        self.call('tools/call',{'name':'workspace_open','arguments':{'workspace_id':lease}})
        self.call('tools/call',{'name':'slice','arguments':{'workspace_id':lease,'plate':1}})
        self.assertEqual(self.sent[0][1]['params']['arguments'],{'plate':1})
        self.call('tools/call',{'name':'workspace_close','arguments':{'workspace_id':lease}})
        self.assertTrue(self.call('tools/call',{'name':'slice','arguments':{'workspace_id':lease}})[1]['result']['isError'])
    def test_instructions_teach_workflow(self):
        instructions=self.call('initialize')[1]['result']['instructions']
        self.assertTrue(instructions.startswith('Call workspace_create'))
        self.assertIn('/artifacts/<workspace_id>/<filename>',instructions)
    def test_shared_id_attach_and_control_catalog_in_both_protocols(self):
        wid='a'*43
        for i in range(2):
            result=self.call('tools/call',{'name':'workspace_attach','arguments':{'workspace_id':wid}})[1]['result']
            body=json.loads(result['content'][0]['text']); self.assertEqual(body['workspace_id'],wid); self.assertEqual(body['created'],i==0)
        for params in ({},{'_meta':{'io.modelcontextprotocol/protocolVersion':'2026-07-28'}}):
            tools=self.call('tools/list',params)[1]['result']['tools']
            names={tool['name'] for tool in tools}
            self.assertTrue({'workspace_attach','workspace_export_print_plates','workspace_publish_file','workspace_export_delete'}<=names)
            composite=next(tool for tool in tools if tool['name']=='workspace_export_print_plates')
            self.assertEqual(composite['inputSchema']['properties']['timeout_s']['maximum'],50)
            self.assertEqual(composite['inputSchema']['properties']['timeout_s']['default'],50)
            publish=next(tool for tool in tools if tool['name']=='workspace_publish_file')
            self.assertIn('/artifacts/<workspace_id>/<relative_path>',publish['description'])
            self.assertIn('/artifacts/<workspace_id>',publish['inputSchema']['properties']['relative_path']['description'])
    def test_composite_export_uses_native_export_then_wait_with_native_headers(self):
        sent=[]
        def forward(generation,data,headers):
            request=json.loads(data); sent.append((generation,request,headers))
            name=request['params']['name']
            value={'path':request['params']['arguments']['path']} if name=='export' else {'satisfied':True}
            return 200,json.dumps({'jsonrpc':'2.0','id':1,'result':{'content':[{'type':'text','text':json.dumps(value)}]}}).encode()
        cache={('tools/list',False):{'tools':[]},('initialize',False):{'instructions':'native'},('server/discover',True):{'instructions':'native'},('tools/list',True):{'tools':[]}}
        router=Router(ExportWorkspace(),cache,forward); wid='a'*43
        status,body=router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'workspace_export_print_plates','arguments':{'workspace_id':wid,'plates':[2]}}}).encode(),{'Mcp-Name':'workspace_export_print_plates'})
        result=json.loads(body)['result']; self.assertEqual(status,200); self.assertFalse(result.get('isError'))
        self.assertEqual([entry[1]['params']['name'] for entry in sent],['export','wait'])
        self.assertEqual(sent[0][1]['params']['arguments'],{'path':'/artifacts/'+wid+'/generated.gcode.3mf','format':'sliced_3mf','plates':2,'overwrite':False})
        self.assertEqual(sent[1][1]['params']['arguments'],{'for':'idle','timeout_s':50})
        self.assertEqual([entry[2]['Mcp-Name'] for entry in sent],['export','wait'])
        self.assertEqual([entry[2]['X-Orca-Composite-Timeout-S'] for entry in sent],['105','105'])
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
        router=Router(self.w,cache,forward); wid='a'*43; self.w.attach(wid); self.w.open(wid)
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
            router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':dict(args,workspace_id=wid)}}).encode(),{'Mcp-Method':'tools/call','Mcp-Name':name})
            request,headers=sent.pop(0)
            self.assertEqual(request['params']['name'],expected_name)
            self.assertEqual(request['params']['arguments'],expected_args)
            self.assertEqual(headers['Mcp-Name'],expected_name)
        # A multi-file request had no equivalent in project_open, so it is not
        # silently changed into one-file semantics.
        router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'open_files','arguments':{'workspace_id':wid,'paths':['/a.3mf','/b.3mf']}}}).encode(),{})
        self.assertEqual(sent.pop(0)[0]['params']['name'],'open_files')
        # Omitted legacy `as` could have meant an automatic mesh import, so it
        # must not be treated as a project open.
        router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'open_files','arguments':{'workspace_id':wid,'paths':['/a.3mf']}}}).encode(),{})
        self.assertEqual(sent.pop(0)[0]['params']['name'],'open_files')
    def test_new_engine_composite_uses_renamed_native_tools(self):
        sent=[]
        def forward(generation,data,headers):
            request=json.loads(data); sent.append((request,headers))
            name=request['params']['name']; value={'path':request['params']['arguments']['path']} if name=='project_export' else {'satisfied':True}
            return 200,json.dumps({'jsonrpc':'2.0','id':1,'result':{'content':[{'type':'text','text':json.dumps(value)}]}}).encode()
        names=['project_export','app_wait']
        cache={('tools/list',False):{'tools':[{'name':name,'inputSchema':{'type':'object','properties':{}}} for name in names]},('initialize',False):{'instructions':'native'},('server/discover',True):{'instructions':'native'},('tools/list',True):{'tools':[]}}
        router=Router(ExportWorkspace(),cache,forward); wid='a'*43
        status,body=router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'workspace_export_print_plates','arguments':{'workspace_id':wid,'plates':[2]}}}).encode(),{})
        self.assertEqual(status,200); self.assertFalse(json.loads(body)['result'].get('isError'))
        self.assertEqual([item[0]['params']['name'] for item in sent],['project_export','app_wait'])
if __name__=='__main__': unittest.main()
