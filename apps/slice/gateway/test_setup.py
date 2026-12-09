"""slice_open with a setup: the plan from a Print setup, the slicer steps, and the call to Print."""
import io
import json
import tempfile
import unittest
from pathlib import Path
import setup_plan
from print_client import PrintClient, PrintRefused, PrintUnavailable
from protocol import Router
from setup_plan import FilamentIndex, SetupError
from studio_store import StudioStore
from test_protocol import Backend, WS
from test_studio import make_workspace
from workspace import Workspace

def profile(folder, name, **fields):
    (Path(folder)/f'{name}.json').write_text(json.dumps(dict(fields,name=name,type='filament')))

def profiles(folder):
    profile(folder,'Bambu PLA Matte @base',filament_id='GFA01',filament_type=['PLA'],instantiation='false')
    for printer in ('X2D 0.4','X2D 0.6','A1 0.4'):
        profile(folder,f'Bambu PLA Matte @BBL {printer} nozzle',inherits='Bambu PLA Matte @base',instantiation='true',compatible_printers=[f'Bambu Lab {printer} nozzle'])
    profile(folder,'Bambu ABS @base',filament_id='GFB00',filament_type=['ABS'],instantiation='false')
    profile(folder,'Bambu ABS @BBL X2D 0.4 nozzle',inherits='Bambu ABS @base',instantiation='true',compatible_printers=['Bambu Lab X2D 0.4 nozzle'])
    profile(folder,'Generic PETG @base',filament_id='GFG99',filament_type=['PETG'],instantiation='false')
    profile(folder,'Generic PETG @BBL X2D 0.4 nozzle',inherits='Generic PETG @base',instantiation='true',compatible_printers=['Bambu Lab X2D 0.4 nozzle'])
    profile(folder,'Generic PETG HF @BBL X2D 0.4 nozzle',inherits='Generic PETG @base',instantiation='true',compatible_printers=['Bambu Lab X2D 0.4 nozzle'])
    # As the slicer ships them: the base carries the slicer's own filament_id, and Bambu's product code is in each preset's setting_id.
    profile(folder,'Bambu PLA Silk @base',filament_id='OFXIbw5D',filament_type=['PLA'],instantiation='false')
    profile(folder,'Bambu PLA Silk @BBL X2D 0.4 nozzle',inherits='Bambu PLA Silk @base',instantiation='true',setting_id='GFSA05_09',compatible_printers=['Bambu Lab X2D 0.4 nozzle'])
    profile(folder,'Bambu Support For PLA @base',filament_id='OFXsup',filament_type=['PLA'],instantiation='false')
    profile(folder,'Bambu Support For PLA @BBL X2D 0.4 nozzle',inherits='Bambu Support For PLA @base',instantiation='true',setting_id='GFSS05_02',compatible_printers=['Bambu Lab X2D 0.4 nozzle'])
    (Path(folder)/'broken.json').write_text('{')
    return FilamentIndex.load(folder)

def reel(material, product, product_id, colour, reel_id=None):
    return {'reel_id':reel_id,'material':material,'product':product,'product_id':product_id,'colour':colour,'remaining_g':500}

def x2d_setup():
    """The X2D as Print describes it: PLA on the left through the AMS, ABS on the right through the AMS HT."""
    return {'printer':'X2D','model':'x2d','build_plate':'textured_pei',
            'nozzles':[{'nozzle':'left','role':'main','drive':'direct','diameter_mm':0.4,'material':'hardened_steel','flow':'standard'},
                       {'nozzle':'right','role':'auxiliary','drive':'bowden','diameter_mm':0.4,'material':'hardened_steel','flow':'standard'}],
            'sources':[{'source':'ams1.slot1','feeds':['left'],'state':'ready','reel':reel('PETG','PETG Matte','GFG03','#FFFFFF')},
                       {'source':'ams1.slot4','feeds':['left'],'state':'ready','reel':reel('PLA','PLA Matte','GFA01','#F99963','reel-orange')},
                       {'source':'ams_ht1','feeds':['right'],'state':'busy','reel':reel('ABS','ABS','GFB00','#87909A')},
                       {'source':'external.left','feeds':['left'],'state':'unknown','reel':None},
                       {'source':'external.right','feeds':['right'],'state':'unknown','reel':reel('PA','PA-CF','GFN03','#000000')}],
            'observed_at':'2026-12-06T05:31:00.000Z'}

NOZZLE_TYPE={'key':'nozzle_type','value':'undefine,undefine,undefine,undefine,undefine,undefine',
             'meta':{'variants':['extruder 1: Direct Drive Standard','extruder 1: Direct Drive High Flow','extruder 1: Direct Drive E3D High Flow',
                                 'extruder 2: Bowden Standard','extruder 2: Bowden High Flow','extruder 2: Bowden E3D High Flow']}}

class PlanTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.index=profiles(self.temp.name)
    def tearDown(self): self.temp.cleanup()
    def test_filament_presets_are_found_by_product_and_printer(self):
        self.assertEqual(self.index.for_product('GFA01','Bambu Lab X2D 0.4 nozzle'),'Bambu PLA Matte @BBL X2D 0.4 nozzle')
        self.assertEqual(self.index.for_product('GFA01','Bambu Lab X2D 0.6 nozzle'),'Bambu PLA Matte @BBL X2D 0.6 nozzle')
        self.assertIsNone(self.index.for_product('GFB00','Bambu Lab A1 0.4 nozzle'))
        self.assertIsNone(self.index.for_product(None,'Bambu Lab X2D 0.4 nozzle'))
        self.assertEqual(self.index.generic('petg','Bambu Lab X2D 0.4 nozzle'),'Generic PETG @BBL X2D 0.4 nozzle')
        self.assertEqual(FilamentIndex.load('/nonexistent').presets,{})
    def test_a_setup_becomes_a_machine_a_plate_and_one_filament_per_reel(self):
        planned=setup_plan.plan(x2d_setup(),self.index)
        self.assertEqual(planned['machine'],('Bambu Lab X2D','0.4'))
        self.assertEqual(planned['build_plate'],'Textured PEI Plate')
        self.assertEqual([(f['filament'],f['source'],f['nozzle'],f['extruder'],f['preset'],f['exact_preset']) for f in planned['filaments']],[
            (1,'ams1.slot1','left',1,'Generic PETG @BBL X2D 0.4 nozzle',False),
            (2,'ams1.slot4','left',1,'Bambu PLA Matte @BBL X2D 0.4 nozzle',True),
            (3,'ams_ht1','right',2,'Bambu ABS @BBL X2D 0.4 nozzle',True)])
        self.assertEqual([s['source'] for s in planned['skipped']],['external.right'])
        self.assertEqual(planned['notes'],[])
    def test_the_slicer_steps_are_in_order_and_name_every_extruder_variant(self):
        calls=setup_plan.steps(setup_plan.plan(x2d_setup(),self.index),NOZZLE_TYPE)
        self.assertEqual(calls,[
            ('project_set_settings',{'values':{'curr_bed_type':'Textured PEI Plate'}}),
            ('settings_set',{'type':'printer','values':{'nozzle_type':','.join(['hardened_steel']*6),'nozzle_volume_type':'Standard,Standard'}}),
            ('preset_select',{'type':'filament','name':'Generic PETG @BBL X2D 0.4 nozzle','filament_slot':1}),
            ('filament_set_colour',{'filament_slot':1,'colour':'#FFFFFF'}),
            ('filament_add',{}),
            ('preset_select',{'type':'filament','name':'Bambu PLA Matte @BBL X2D 0.4 nozzle','filament_slot':2}),
            ('filament_set_colour',{'filament_slot':2,'colour':'#F99963'}),
            ('filament_add',{}),
            ('preset_select',{'type':'filament','name':'Bambu ABS @BBL X2D 0.4 nozzle','filament_slot':3}),
            ('filament_set_colour',{'filament_slot':3,'colour':'#87909A'}),
            ('plate_set_settings',{'values':{'filament_map_mode':'Manual','filament_map':[1,1,2]}})])
    def test_what_the_setup_does_not_know_is_left_alone_and_said(self):
        setup=x2d_setup(); setup['build_plate']='unknown'; setup['nozzles'][1].update(material='unknown',flow='unknown'); setup['sources']=[]
        planned=setup_plan.plan(setup,self.index)
        self.assertEqual(len(planned['notes']),3)
        calls=setup_plan.steps(planned,NOZZLE_TYPE)
        # Only the left nozzle's three variants are written; the right keeps the slicer's own.
        self.assertEqual(calls,[('settings_set',{'type':'printer','values':{'nozzle_type':'hardened_steel,hardened_steel,hardened_steel,undefine,undefine,undefine'}})])
    def test_a_planned_size_picks_that_machine_preset(self):
        setup=x2d_setup()
        for nozzle in setup['nozzles']: nozzle['diameter_mm']=0.6
        planned=setup_plan.plan(setup,self.index)
        self.assertEqual(planned['printer_preset'],'Bambu Lab X2D 0.6 nozzle')
        self.assertEqual([f['preset'] for f in planned['filaments']],['Bambu PLA Matte @BBL X2D 0.6 nozzle'])
    def test_nozzles_of_different_sizes_slice_on_the_first_extruders_preset_with_each_size_written(self):
        setup=x2d_setup()
        left=next(n for n in setup['nozzles'] if n['nozzle']=='left'); left.update(diameter_mm=0.6)
        planned=setup_plan.plan(setup,self.index)
        self.assertEqual(planned['printer_preset'],'Bambu Lab X2D 0.6 nozzle')
        self.assertEqual(planned['machine'],('Bambu Lab X2D','0.6/0.4'))
        self.assertEqual(planned['base_nozzle'],'0.6')
        calls=setup_plan.steps(planned)
        printer=next(arguments['values'] for name,arguments in calls if name=='settings_set' and arguments.get('type')=='printer')
        self.assertEqual(printer['nozzle_diameter'],'0.6,0.4')
        # The other way round: the left (first extruder) names the preset.
        for n in setup['nozzles']: n['diameter_mm']=0.6 if n['nozzle']=='right' else 0.4
        planned=setup_plan.plan(setup,self.index)
        self.assertEqual((planned['printer_preset'],planned['machine'][1]),('Bambu Lab X2D 0.4 nozzle','0.4/0.6'))
    def test_machine_sizes_read_one_size_or_each_extruders(self):
        self.assertEqual(setup_plan.machine_size(['0.4','0.4']),'0.4')
        self.assertEqual(setup_plan.machine_size(['0.6','0.4']),'0.6/0.4')
        self.assertEqual(setup_plan.base_size('0.6/0.4'),'0.6')
        self.assertEqual(setup_plan.base_size('0.4'),'0.4')
    def test_setups_the_slicer_cannot_take_are_refused_in_plain_words(self):
        for change,words in [(lambda s: s.update(model='ender3'),'no machine'),
                             (lambda s: s['nozzles'][0].update(diameter_mm='unknown'),'size in the setup is unknown'),
                             (lambda s: s.update(nozzles=[]),'names no nozzles')]:
            setup=x2d_setup(); change(setup)
            with self.assertRaisesRegex(SetupError,words): setup_plan.plan(setup,self.index)
    def test_a_one_nozzle_printer_gets_its_nozzle_material_whatever_its_variants_are_called(self):
        extruders=[{'extruder':1,'material':'stainless_steel'}]
        # The slicer names no variants, names them without an extruder number, or lists several for the one extruder.
        self.assertEqual(setup_plan.nozzle_type_value('undefine',None,extruders),'stainless_steel')
        self.assertEqual(setup_plan.nozzle_type_value('undefine,undefine',['Direct Drive Standard','Direct Drive High Flow'],extruders),'stainless_steel,stainless_steel')
        # Two nozzles with nothing to tell their variants apart are still left alone.
        two=[{'extruder':1,'material':'hardened_steel'},{'extruder':2,'material':'hardened_steel'}]
        self.assertIsNone(setup_plan.nozzle_type_value('undefine,undefine',None,two))
    def test_a_one_nozzle_printer_needs_no_nozzle_map(self):
        setup={'printer':'A1','model':'a1','build_plate':'textured_pei','nozzles':[{'nozzle':'main','diameter_mm':0.4,'material':'stainless_steel','flow':'standard'}],
               'sources':[{'source':'external','feeds':['main'],'state':'ready','reel':reel('PLA','PLA Matte','GFA01','#FFFFFF')}]}
        calls=setup_plan.steps(setup_plan.plan(setup,self.index),{'value':'undefine','meta':{'variants':['extruder 1']}})
        self.assertEqual([name for name,_ in calls],['project_set_settings','settings_set','preset_select','filament_set_colour'])
        self.assertEqual(calls[1][1]['values'],{'nozzle_type':'stainless_steel','nozzle_volume_type':'Standard'})

class Reply(io.BytesIO):
    def __init__(self, body, kind='application/json', session='s1'):
        super().__init__(body if isinstance(body,bytes) else json.dumps(body).encode()); self.headers={'Content-Type':kind,'Mcp-Session-Id':session}
    def __enter__(self): return self
    def __exit__(self,*a): return False

def print_server(tool_result, seen, sse=False):
    def opener(request, timeout=None):
        body=json.loads(request.data); seen.append((body,dict(request.header_items())))
        if body['method']=='initialize': return Reply({'jsonrpc':'2.0','id':body['id'],'result':{'protocolVersion':'2025-06-18'}})
        if body['method']=='notifications/initialized': return Reply(b'')
        answer={'jsonrpc':'2.0','id':body['id'],'result':tool_result}
        return Reply(('event: message\ndata: '+json.dumps(answer)+'\n\n').encode(),'text/event-stream') if sse else Reply(answer)
    return opener

def tool_text(value, error=False): return {'content':[{'type':'text','text':value if isinstance(value,str) else json.dumps(value)}],**({'isError':True} if error else {})}

class PrintClientTests(unittest.TestCase):
    def test_it_signs_in_as_the_app_and_reads_the_setup(self):
        for sse in (False,True):
            seen=[]
            client=PrintClient('https://mcp.example/print','tok',opener=print_server(tool_text({'setup':x2d_setup()}),seen,sse))
            self.assertEqual(client.setup('X2D')['model'],'x2d')
            self.assertEqual([body['method'] for body,_ in seen],['initialize','notifications/initialized','tools/call'])
            self.assertEqual(seen[2][0]['params'],{'name':'printer_setup','arguments':{'printer':'X2D'}})
            self.assertTrue(all(headers['Authorization']=='Bearer tok' for _,headers in seen))
            self.assertEqual(seen[2][1]['Mcp-session-id'],'s1')
    def test_a_planned_setup_passes_the_change_through(self):
        seen=[]
        change={'build_plate':'engineering','nozzles':[{'nozzle':'left','diameter_mm':0.6}]}
        client=PrintClient('https://mcp.example/print','t',opener=print_server(tool_text({'possible_setup':True,'setup':x2d_setup()}),seen))
        client.setup({'printer':'X2D','change':change})
        self.assertEqual(seen[2][0]['params']['arguments'],{'printer':'X2D','change':change})
    def test_print_saying_no_is_told_in_its_words(self):
        refused=tool_text({'possible_setup':False,'reasons':[{'field':'build_plate','message':'X2D has no cool build plate recorded as owned.'}]})
        with self.assertRaisesRegex(PrintRefused,'cannot be made: X2D has no cool build plate'): PrintClient('https://mcp.example/print','t',opener=print_server(refused,[])).setup({'printer':'X2D','change':{'build_plate':'cool'}})
        with self.assertRaisesRegex(PrintRefused,'Say which printer'): PrintClient('https://mcp.example/print','t',opener=print_server(tool_text('Error: Say which printer: X2D, A1.',True),[])).setup('nope')
        with self.assertRaises(PrintRefused): PrintClient('https://mcp.example/print','t',opener=print_server(tool_text({}),[])).setup({'printer':'X2D','view':'possible'})
    def test_print_being_away_is_not_a_refusal(self):
        def down(request, timeout=None): raise OSError('connection refused')
        with self.assertRaisesRegex(PrintUnavailable,'could not be reached'): PrintClient('https://mcp.example/print','t',opener=down).setup('X2D')
        with self.assertRaises(PrintUnavailable): PrintClient('https://mcp.example/print','t',opener=print_server(tool_text('not json'),[])).setup('X2D')
        with self.assertRaises(ValueError): PrintClient('','t')

class FakePrint:
    def __init__(self, setup=None, error=None): self.value,self.error,self.asked=setup,error,[]
    def setup(self, wanted):
        self.asked.append(wanted)
        if self.error: raise self.error
        return self.value

class OpenTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); base=Path(self.temp.name)
        self.studio_root=base/'workspaces'; make_workspace(self.studio_root,WS)
        (base/'profiles').mkdir(); self.index=profiles(base/'profiles')
        self.backend=Backend(base/'art'); self.w=Workspace(self.backend,studio=StudioStore(self.studio_root)); self.sent=[]
        self.cache={('tools/list',False):{'tools':[]},('initialize',False):{},('server/discover',True):{},('tools/list',True):{'tools':[]}}
        self.machine=('Bambu Lab X2D','0.4,0.4'); self.fail_on=None; self.metas=[]; self.reject_bare=False; self.rows=[{'filament_slot':1,'mixed':False,'preset':'Generic PLA','type':'PLA'}]
        self.asks=[]; self.objects=[]; self.outside=[]; self.supports={}; self.outside_pages=None; self.slow_switch=False; self.pending_switch=None; self.quiet_wait=False; self.suggest=False
    def tearDown(self): self.temp.cleanup()
    def forward(self, generation, data, headers):
        call=json.loads(data)['params']; self.sent.append((call['name'],call['arguments'])); self.metas.append(call.get('_meta'))
        if self.reject_bare and '_meta' not in call: return 400,json.dumps({'jsonrpc':'2.0','id':1,'error':{'code':-32600,'message':'protocol version missing'}}).encode()
        if call['name']==self.fail_on: return 200,json.dumps({'result':{'isError':True,'content':[{'type':'text','text':'no such preset'}]}}).encode()
        if call['name']=='filament_add': self.rows.append({'filament_slot':len(self.rows)+1,'mixed':False,'preset':None,'type':'PLA'})
        args=call['arguments']
        if call['name']=='settings_set' and args.get('type')=='process' and self.suggest:
            self.suggest=False
            return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps({'status':'blocked_by_dialog','job':'j5','dialogs':[{'title':'Suggestion','message':'?','buttons':[{'label':'Yes'},{'label':'No'}]}]})}]}}).encode()
        if call['name']=='preset_select' and args.get('type')=='printer' and self.slow_switch:
            self.pending_switch=args['name']
            return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps({'status':'running','job':'j9'})}]}}).encode()
        if call['name']=='app_wait' and self.pending_switch:
            name=self.pending_switch; self.pending_switch=None; self.machine=(name.rsplit(' ',2)[0],name.rsplit(' ',2)[1]); self.rows[:]=[{'filament_slot':1,'mixed':False,'preset':'Default filament','type':'PLA'}]
        if call['name']=='settings_set' and args.get('type')=='printer' and 'nozzle_diameter' in args.get('values',{}):
            self.machine=(self.machine[0],args['values']['nozzle_diameter'])
        if call['name']=='preset_select' and args.get('type')=='printer':
            # As the slicer does: another printer drops the project's filaments to one of its own, and may ask about unsaved changes.
            self.machine=(args['name'].rsplit(' ',2)[0],','.join([args['name'].rsplit(' ',2)[1]]*(2 if 'X2D' in args['name'] else 1)))
            self.rows[:]=[{'filament_slot':1,'mixed':False,'preset':'Default filament','type':'PLA'}]
            if self.asks: return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps({'status':'blocked_by_dialog','job':'j1','dialogs':[self.asks.pop(0)]})}]}}).encode()
        elif call['name']=='preset_select': self.rows[args['filament_slot']-1]['preset']=args['name']
        if call['name']=='app_wait' and self.asks and self.quiet_wait:
            # As the real slicer does: a wait for a job held by a further dialog says only that it is still running.
            return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps({'status':'running','job':'j1','note':'Still running; wait again.'})}]}}).encode()
        if call['name']=='dialog_answer' and self.quiet_wait and self.asks and self.asks[0].get('shown'): self.asks.pop(0)
        if call['name']=='app_wait' and self.asks:
            return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps({'status':'blocked_by_dialog','job':'j1','dialogs':[self.asks.pop(0)]})}]}}).encode()
        if call['name']=='object_list':
            page=self.outside_pages[args.get('offset',0)] if self.outside_pages and not args.get('detail') else (self.outside,None)
            return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps({'plates':[{'index':0,'objects':self.objects}],'outside':page[0],**({'next_offset':page[1]} if page[1] else {})})}]}}).encode()
        if call['name']=='app_state':
            shown=[]
            if self.quiet_wait and self.asks: self.asks[0]['shown']=True; shown=[{k:v for k,v in self.asks[0].items() if k!='shown'}]
            return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps({'presets':{'process':'0.20mm Standard @BBL A1'},'dialogs':shown})}]}}).encode()
        if call['name']=='settings_get' and args.get('type')=='process':
            return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps({'items':[{'key':key,'value':self.supports.get(key,'0')} for key in args['keys']]})}]}}).encode()
        value={'items':[NOZZLE_TYPE,{'key':'printer_model','value':self.machine[0]},{'key':'nozzle_diameter','value':self.machine[1]}]} if call['name']=='settings_get' else {'filaments':self.rows} if call['name']=='filament_list' else {'ok':True}
        return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps(value)}]}}).encode()
    def router(self, print_app): return Router(self.w,self.cache,self.forward,studio_root=self.studio_root,print_app=print_app,filaments=self.index)
    def open(self, router, arguments):
        status,raw=router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'slice_open','arguments':dict(arguments,workspace=WS)}}).encode(),{})
        result=json.loads(raw)['result']; text=result['content'][0]['text']
        return (None,text) if result.get('isError') else (json.loads(text),None)
    def test_a_product_is_found_by_the_code_in_the_presets_setting_id(self):
        self.assertEqual(self.index.for_product('GFA05','Bambu Lab X2D 0.4 nozzle'),'Bambu PLA Silk @BBL X2D 0.4 nozzle')
        self.assertEqual(self.index.for_product('GFS05','Bambu Lab X2D 0.4 nozzle'),'Bambu Support For PLA @BBL X2D 0.4 nozzle')
        self.assertEqual(self.index.for_product('GFA01','Bambu Lab X2D 0.4 nozzle'),'Bambu PLA Matte @BBL X2D 0.4 nozzle')
        self.assertIsNone(self.index.for_product('OFXIbw5D','Bambu Lab X2D 0.4 nozzle'))
    def test_slicer_calls_carry_the_callers_protocol_version(self):
        # The slicer refuses a call whose body does not name the protocol version its headers do.
        self.reject_bare=True; meta={'io.modelcontextprotocol/protocolVersion':'2026-07-28'}
        router=self.router(FakePrint(x2d_setup()))
        request={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'slice_open','arguments':{'workspace':WS,'setup':'X2D'},'_meta':meta}}
        status,raw=router.handle(json.dumps(request).encode(),{})
        result=json.loads(raw)['result']
        self.assertFalse(result.get('isError'),result['content'][0]['text'])
        self.assertTrue(self.metas and all(sent==meta for sent in self.metas))
    def test_a_call_the_slicer_rejects_outright_says_why(self):
        self.reject_bare=True
        _,text=self.open(self.router(FakePrint(x2d_setup())),{'setup':'X2D'})
        self.assertIn('the slicer refused settings_get: protocol version missing',text)
    def test_a_new_workspace_is_put_on_the_setup_print_gives(self):
        print_app=FakePrint(x2d_setup())
        result,_=self.open(self.router(print_app),{'setup':'X2D'})
        self.assertEqual(print_app.asked,['X2D'])
        self.assertEqual(self.backend.printer,('Bambu Lab X2D','0.4'))
        self.assertEqual([name for name,_ in self.sent],['settings_get','filament_list','project_set_settings','settings_set','preset_select','filament_set_colour','filament_add','preset_select','filament_set_colour','filament_add','preset_select','filament_set_colour','plate_set_settings'])
        self.assertTrue(result['setup_applied'])
        self.assertEqual(result['setup'],x2d_setup())
        self.assertEqual(result['filaments'][1],{'filament':2,'source':'ams1.slot4','nozzle':'left','material':'PLA','product':'PLA Matte','colour':'#F99963','reel_id':'reel-orange'})
        self.assertEqual(result['not_loaded'][0]['source'],'external.right')
        self.assertNotIn('preset',json.dumps(result['filaments']))
        self.assertEqual(self.w.stored_setup(WS),x2d_setup())
    def test_a_workspace_with_a_setup_keeps_it(self):
        router=self.router(FakePrint(x2d_setup()))
        self.open(router,{'setup':'X2D'}); self.w.close(self.w.slot(WS)); self.sent.clear()
        other=dict(x2d_setup(),build_plate='engineering')
        router.print_app=FakePrint(other)
        result,_=self.open(router,{'setup':{'printer':'X2D','change':{'build_plate':'engineering'}}})
        self.assertFalse(result['setup_applied'])
        self.assertEqual(result['setup']['build_plate'],'textured_pei')
        self.assertEqual(self.sent,[]); self.assertEqual(router.print_app.asked,[])
    def test_print_refusing_or_being_away_opens_nothing(self):
        for error,words in [(PrintRefused('that setup cannot be made: X2D has no cool build plate recorded as owned.'),'no cool build plate'),
                            (PrintUnavailable('the Print app could not be reached: timed out'),'Nothing was opened')]:
            _,text=self.open(self.router(FakePrint(error=error)),{'setup':'X2D'})
            self.assertIn(words,text); self.assertEqual(self.w.state,'idle'); self.assertIsNone(self.w.stored_setup(WS))
        _,text=self.open(self.router(None),{'setup':'X2D'})
        self.assertIn('not connected to the Print app',text)
        _,text=self.open(self.router(FakePrint(x2d_setup())),{'setup':'X2D','nozzle':'0.4'})
        self.assertIn('not both',text)
    def test_a_slicer_step_that_fails_is_reported_and_no_setup_is_recorded(self):
        self.fail_on='preset_select'
        _,text=self.open(self.router(FakePrint(x2d_setup())),{'setup':'X2D'})
        self.assertIn('the slicer refused preset_select: no such preset',text)
        self.assertIsNone(self.w.stored_setup(WS))
    def test_a_setup_that_stopped_part_way_is_finished_by_asking_again(self):
        router=self.router(FakePrint(x2d_setup())); self.fail_on='filament_set_colour'
        _,text=self.open(router,{'setup':'X2D'})
        self.assertIn('call slice_open with the same setup again',text)
        self.assertEqual(self.w.setup_pending(WS),['Bambu Lab X2D','0.4']); self.assertEqual(self.w.state,'active')
        # Asked again while the slicer is still open: nothing is opened twice and no filament is added twice.
        self.fail_on=None; self.sent.clear()
        result,_=self.open(router,{'setup':'X2D'})
        self.assertTrue(result['setup_applied']); self.assertEqual(len(self.rows),3)
        self.assertEqual([name for name,_ in self.sent].count('filament_add'),2)
        self.assertIsNone(self.w.setup_pending(WS)); self.assertEqual(self.w.stored_setup(WS),x2d_setup())
    def test_a_setup_that_stopped_is_still_applied_after_the_workspace_was_closed(self):
        router=self.router(FakePrint(x2d_setup())); self.fail_on='plate_set_settings'
        self.open(router,{'setup':'X2D'}); self.w.close(self.w.slot(WS))
        self.backend.describe=lambda i: {'recovery_required':False,'has_checkpoint':True}
        self.fail_on=None; self.sent.clear()
        result,_=self.open(router,{'setup':'X2D'})
        self.assertTrue(result['setup_applied']); self.assertNotIn('filament_add',[name for name,_ in self.sent])
        self.assertEqual(self.w.stored_setup(WS),x2d_setup())
    def test_a_workspace_opened_by_hand_is_not_given_a_setup_for_another_machine(self):
        router=self.router(FakePrint(x2d_setup()))
        self.open(router,{'printer_model':'a1'}); self.sent.clear()
        result,_=self.open(router,{'setup':'X2D'})
        self.assertFalse(result['setup_applied']); self.assertIsNone(result['setup'])
        self.assertEqual(self.sent,[]); self.assertEqual(self.backend.printer,('Bambu Lab A1','0.4')); self.assertIsNone(self.w.stored_setup(WS))
    def test_an_unfinished_setup_is_not_finished_for_another_machine(self):
        router=self.router(FakePrint(x2d_setup())); self.fail_on='plate_set_settings'
        self.open(router,{'setup':'X2D'}); self.fail_on=None
        router.print_app=FakePrint(dict(x2d_setup(),nozzles=[dict(n,diameter_mm=0.6) for n in x2d_setup()['nozzles']]))
        _,text=self.open(router,{'setup':'X2D'})
        self.assertIn('did not finish',text); self.assertIsNone(self.w.stored_setup(WS))
    def test_a_second_setup_waits_its_turn(self):
        router=self.router(FakePrint(x2d_setup())); answers=[]
        inner=self.forward
        def forward(generation,data,headers):
            if json.loads(data)['params']['name']=='filament_list': answers.append(self.open(router,{'setup':'X2D'}))
            return inner(generation,data,headers)
        router.forward=forward
        result,_=self.open(router,{'setup':'X2D'})
        self.assertTrue(result['setup_applied']); self.assertEqual(len(self.rows),3)
        self.assertIn('being applied',answers[0][1])
    def test_a_reply_cut_short_counts_as_print_being_away(self):
        import http.client
        def cut(request, timeout=None): raise http.client.IncompleteRead(b'')
        with self.assertRaises(PrintUnavailable): PrintClient('https://mcp.example/print','t',opener=cut).call('plate_check',{})
    def assign(self, router, entries):
        status,raw=router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'slice_assign','arguments':{'workspace':WS,'assign':entries}}}).encode(),{})
        result=json.loads(raw)['result']; text=result['content'][0]['text']
        return (None,text) if result.get('isError') else (json.loads(text),None)
    def test_filaments_are_assigned_by_source_or_number(self):
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'}); self.sent.clear()
        result,_=self.assign(router,[{'filament':'ams1.slot4','object':0},{'filament':1,'object':0,'part':2},{'filament':3,'role':'support_interface'},{'filament':3,'role':'support','object_id':7}])
        self.assertEqual(self.sent[0][0],'filament_list')
        self.assertEqual(self.sent[1:],[('settings_set',{'object':0,'target':'object','values':{'extruder':2}}),
                                    ('settings_set',{'object':0,'part':2,'target':'part','values':{'extruder':1}}),
                                    ('settings_set',{'type':'process','values':{'support_interface_filament':3}}),
                                    ('settings_set',{'object_id':7,'target':'object','values':{'support_filament':3}})])
        self.assertEqual(result['assigned'][0],{'object':0,'role':'model','filament':2,'source':'ams1.slot4','nozzle':'left','material':'PLA'})
    def test_a_wrong_assignment_changes_nothing(self):
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'}); self.sent.clear()
        for entries,words in (([{'filament':1,'object':0},{'filament':'ams3.slot1','object':1}],'no filament is loaded from ams3.slot1'),
                              ([{'filament':1}],'needs the object'),([{'filament':0,'object':0}],'filament number from 1'),
                              ([{'filament':1,'role':'support','object':0,'part':1}],'not a part')):
            _,text=self.assign(router,entries); self.assertIn(words,text)
        self.assertEqual({name for name,_ in self.sent},{'filament_list'})
    def test_a_project_with_its_own_filaments_is_not_assigned_by_source(self):
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'})
        self.rows[1]['preset']='Bambu PETG HF @BBL X2D'; self.rows[1]['type']='PETG'; self.sent.clear()
        _,text=self.assign(router,[{'filament':'ams1.slot4','object':0}])
        self.assertIn('the project has its own filaments',text); self.assertIn('Bambu PETG HF',text)
        result,_=self.assign(router,[{'filament':2,'object':0}])
        self.assertEqual(result['assigned'],[{'object':0,'role':'model','filament':2,'material':'PETG'}])
        _,text=self.assign(router,[{'filament':9,'object':0}]); self.assertIn('no filament 9',text)
    def set_setup(self, router, wanted):
        status,raw=router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'slice_set_setup','arguments':{'workspace':WS,'setup':wanted}}}).encode(),{})
        result=json.loads(raw)['result']; text=result['content'][0]['text']
        return (None,text) if result.get('isError') else (json.loads(text),None)
    def test_an_open_workspace_can_be_moved_to_a_planned_setup(self):
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'}); self.sent.clear()
        planned=x2d_setup(); planned['build_plate']='engineering'
        loaded=[source for source in planned['sources'] if source.get('reel')]
        loaded[0]['reel'],loaded[1]['reel']=loaded[1]['reel'],loaded[0]['reel']
        router.print_app=FakePrint(planned)
        result,_=self.set_setup(router,{'printer':'X2D','change':{'build_plate':'engineering'}})
        self.assertEqual(result['setup']['build_plate'],'engineering'); self.assertEqual(self.w.stored_setup(WS),planned)
        self.assertEqual(result['changed_filaments'],[1,2]); self.assertEqual(result['unused_filaments'],[])
        self.assertNotIn('filament_add',[name for name,_ in self.sent]); self.assertEqual(len(self.rows),3)
        self.assertIn(('project_set_settings',{'values':{'curr_bed_type':'Engineering Plate'}}),self.sent)
    def mixed_setup(self, left=0.6, right=0.4):
        setup=x2d_setup()
        for n in setup['nozzles']: n['diameter_mm']=left if n['nozzle']=='left' else right
        return setup
    def test_a_new_workspace_opens_on_nozzles_of_different_sizes(self):
        result,text=self.open(self.router(FakePrint(self.mixed_setup())),{'setup':'X2D'})
        self.assertIsNone(text)
        self.assertEqual(self.backend.printer,('Bambu Lab X2D','0.6'))
        printer=next(a['values'] for n,a in self.sent if n=='settings_set' and a.get('type')=='printer')
        self.assertEqual(printer['nozzle_diameter'],'0.6,0.4')
        self.assertTrue(result['setup_applied'])
    def test_a_workspace_moves_to_and_from_nozzles_of_different_sizes(self):
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'})
        # 0.4 on both -> left 0.6: the first extruder's size changes, so the 0.6 preset is picked and the right is set to 0.4.
        router.print_app=FakePrint(self.mixed_setup()); self.sent.clear()
        result,text=self.set_setup(router,'X2D')
        self.assertIsNone(text)
        self.assertIn(('preset_select',{'type':'printer','name':'Bambu Lab X2D 0.6 nozzle'}),[(n,{k:v for k,v in a.items() if k in ('type','name')}) for n,a in self.sent])
        self.assertEqual(self.machine,('Bambu Lab X2D','0.6,0.4'))
        self.assertEqual(result['moved']['to'],{'machine':'Bambu Lab X2D','nozzle_mm':'0.6/0.4'})
        # left 0.6, right 0.4 -> 0.6 on both: the same preset, so only the sizes are written and the filaments stay.
        router.print_app=FakePrint(self.mixed_setup(0.6,0.6)); self.sent.clear()
        result,text=self.set_setup(router,'X2D')
        self.assertIsNone(text)
        self.assertNotIn('preset_select',[n for n,a in self.sent if a.get('type')=='printer'])
        self.assertEqual(self.machine,('Bambu Lab X2D','0.6,0.6'))
        self.assertNotIn('moved',result)
    def test_a_change_of_the_right_nozzles_size_alone_keeps_every_filament_number(self):
        router=self.router(FakePrint(self.mixed_setup(0.4,0.6))); self.open(router,{'setup':'X2D'})
        first,_=self.set_setup(router,'X2D'); loaded=[f['source'] for f in first['filaments']]
        emptied=self.mixed_setup(0.4,0.6); next(source for source in emptied['sources'] if source['source']==loaded[0])['reel']=None
        router.print_app=FakePrint(emptied); before,_=self.set_setup(router,'X2D')
        numbers=[(f['filament'],f['source']) for f in before['filaments']]
        self.assertEqual(numbers[0][0],2)
        right=x2d_setup(); next(source for source in right['sources'] if source['source']==loaded[0])['reel']=None
        router.print_app=FakePrint(right); self.sent.clear()
        result,text=self.set_setup(router,'X2D')
        self.assertIsNone(text)
        self.assertEqual([(f['filament'],f['source']) for f in result['filaments']],numbers)
        self.assertEqual(self.machine,('Bambu Lab X2D','0.4,0.4'))
    def test_emptying_a_source_keeps_every_other_filament_number(self):
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'})
        first,_=self.set_setup(router,'X2D'); loaded=[f['source'] for f in first['filaments']]
        planned=x2d_setup(); next(source for source in planned['sources'] if source['source']==loaded[0])['reel']=None
        router.print_app=FakePrint(planned); self.sent.clear()
        result,text=self.set_setup(router,'X2D')
        self.assertIsNone(text)
        self.assertEqual([(f['filament'],f['source']) for f in result['filaments']],[(number+2,source) for number,source in enumerate(loaded[1:])])
        self.assertEqual(result['changed_filaments'],[]); self.assertEqual(result['unused_filaments'],[1])
        mapped=[arguments for name,arguments in self.sent if name=='plate_set_settings'][-1]['values']['filament_map']
        self.assertEqual(len(mapped),len(loaded)); self.assertEqual(mapped[0],1)
        # The numbers hold on the next change too, and by source.
        self.sent.clear(); again,_=self.set_setup(router,'X2D')
        self.assertEqual(again['changed_filaments'],[]); self.assertEqual([f['filament'] for f in again['filaments']],[f['filament'] for f in result['filaments']])
        assigned,_=self.assign(router,[{'filament':loaded[1],'object':0}]); self.assertEqual(assigned['assigned'][0]['filament'],2)
    def test_another_reel_of_the_same_product_still_counts_as_a_change(self):
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'})
        planned=x2d_setup(); reel=next(source for source in planned['sources'] if source['source']=='ams1.slot4')['reel']
        reel['colour']='#0A2CA5'; reel['reel_id']='reel-blue'
        router.print_app=FakePrint(planned)
        result,_=self.set_setup(router,'X2D')
        self.assertEqual(result['changed_filaments'],[2])
    def a1_setup(self):
        return {'printer':'A1','model':'a1','build_plate':'textured_pei','nozzles':[{'nozzle':'left','diameter_mm':0.4,'material':'stainless_steel','flow':'standard'}],
                'sources':[{'source':'external','feeds':['left'],'reel':reel('PLA','Bambu Lab PLA Matte','GFA01','#000000','reel-black')},
                           {'source':'ams1.slot1','feeds':['left'],'reel':reel('PLA','Bambu Lab PLA Matte','GFA01','#FFFFFF')}]}
    def test_a_project_moves_to_another_printer_with_its_filaments_carried_over(self):
        router=self.router(FakePrint(x2d_setup())); first,_=self.open(router,{'setup':'X2D'})
        was={f['filament']:f for f in first['filaments']}
        pla=next(number for number,f in was.items() if f['material']=='PLA'); abs_=next(number for number,f in was.items() if f['material']=='ABS')
        self.objects=[{'index':0,'name':'Body','filament':pla,'parts':[{'index':0,'type':'part','filament':pla},{'index':1,'type':'part','filament':abs_}]},
                      {'index':1,'name':'Lid','filament':abs_,'overrides':['support_filament'],'parts':[{'index':0,'filament':abs_,'painted':{'mmu':{'2':40}}}]}]
        self.supports={'support_interface_filament':str(pla)}; self.outside=[{'index':1}]
        self.asks=[{'title':'Transfer or discard changes','message':'printer','buttons':[{'label':'Discard'},{'label':'Save'}]},
                   {'title':'Transfer or discard changes','message':'process','buttons':[{'label':'Transfer'},{'label':'Discard'},{'label':'Save'}]}]
        a1=self.a1_setup(); a1['sources'][0]['reel']['colour']=was[pla]['colour']
        router.print_app=FakePrint(a1); self.sent.clear()
        result,text=self.set_setup(router,'A1')
        self.assertIsNone(text)
        self.assertEqual(result['moved'],{'from':{'machine':'Bambu Lab X2D','nozzle_mm':'0.4'},'to':{'machine':'Bambu Lab A1','nozzle_mm':'0.4'}})
        self.assertIn(('preset_select',{'type':'printer','name':'Bambu Lab A1 0.4 nozzle'}),self.sent)
        self.assertEqual([arguments['button'] for name,arguments in self.sent if name=='dialog_answer'],['Discard','Transfer'])
        now=next(f['filament'] for f in result['filaments'] if f['material']=='PLA' and f['colour']==was[pla]['colour'])
        self.assertEqual([(r['was'],r['now']) for r in result['reassigned']],[(pla,now)])
        self.assertEqual(result['reassigned'][0]['used_by'],['object 0','support interface'])
        self.assertEqual([(u['was'],u['material'],u['used_by']) for u in result['unmatched']],[(abs_,'ABS',['object 0 part 1','object 1'])])
        sets=[arguments for name,arguments in self.sent if name=='settings_set' and arguments.get('type')!='printer']
        self.assertEqual(sets,[{'target':'object','object':0,'values':{'extruder':now}},{'target':'part','object':0,'part':0,'values':{'extruder':now}},{'type':'process','values':{'support_interface_filament':now}}])
        self.assertEqual(result['outside_bed'],[1]); self.assertEqual(result['process_preset'],'0.20mm Standard @BBL A1')
        self.assertTrue(any('painted' in note for note in result['move_notes'])); self.assertTrue(any('its own support_filament' in note for note in result['move_notes']))
        self.assertEqual(self.w.stored_setup(WS),a1); self.assertIsNone(self.w.stored_move(WS))
        self.assertEqual(len(self.rows),2)
    def test_a_workspace_opened_again_says_what_it_was_set_up_for(self):
        router=self.router(FakePrint(x2d_setup())); first,_=self.open(router,{'setup':'X2D'})
        self.w.close(self.w.slot(WS)); again,text=self.open(router,{})
        self.assertIsNone(text)
        self.assertEqual(again['setup'],first['setup']); self.assertEqual(again['filaments'],first['filaments'])
        named,_=self.open(router,{'setup':'X2D'})
        self.assertFalse(named['setup_applied']); self.assertEqual(named['filaments'],first['filaments'])
    def test_a_second_dialog_the_wait_does_not_report_is_still_answered(self):
        # Seen on the real slicer: after the printer's dialog is answered, the wait for the switch says "running" while
        # the process dialog is up; only the app's state shows it.
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'})
        self.objects=[{'index':0,'name':'Body','filament':1,'parts':[{'index':0,'type':'part','filament':1}]}]
        self.quiet_wait=True
        self.asks=[{'title':'Transfer or discard changes','message':'printer','buttons':[{'label':'Discard'},{'label':'Save'}]},
                   {'title':'Transfer or discard changes','message':'process','buttons':[{'label':'Transfer'},{'label':'Discard'},{'label':'Save'}]}]
        router.print_app=FakePrint(self.a1_setup()); self.sent.clear()
        result,text=self.set_setup(router,'A1')
        self.assertIsNone(text)
        self.assertEqual([arguments['button'] for name,arguments in self.sent if name=='dialog_answer'],['Discard','Transfer'])
        self.assertEqual(result['moved']['to'],{'machine':'Bambu Lab A1','nozzle_mm':'0.4'})
    def test_a_move_that_stopped_part_way_is_finished_by_the_same_call(self):
        router=self.router(FakePrint(x2d_setup())); first,_=self.open(router,{'setup':'X2D'})
        pla=next(f['filament'] for f in first['filaments'] if f['material']=='PLA')
        self.objects=[{'index':0,'name':'Body','filament':pla}]
        router.print_app=FakePrint(self.a1_setup()); self.fail_on='filament_add'
        _,text=self.set_setup(router,'A1')
        self.assertIn('not finished',text); self.assertEqual(self.machine[0],'Bambu Lab A1'); self.assertIsNotNone(self.w.stored_move(WS))
        # The printer is switched and the objects were dropped to filament 1; the record still says what they printed with.
        self.fail_on=None; self.objects=[{'index':0,'name':'Body','filament':1}]; self.sent.clear()
        result,text=self.set_setup(router,'A1')
        self.assertIsNone(text); self.assertNotIn(('preset_select',{'type':'printer','name':'Bambu Lab A1 0.4 nozzle'}),self.sent)
        self.assertEqual(result['moved']['from']['machine'],'Bambu Lab X2D'); self.assertEqual(result['reassigned'][0]['was'],pla)
        self.assertEqual(result['reassigned'][0]['used_by'],['object 0']); self.assertIsNone(self.w.stored_move(WS))
    def test_a_printer_the_slicer_refuses_leaves_nothing_to_carry(self):
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'})
        router.print_app=FakePrint(self.a1_setup()); self.fail_on='preset_select'
        _,text=self.set_setup(router,'A1')
        self.assertIn('no such preset',text); self.assertEqual(self.machine[0],'Bambu Lab X2D')
        self.assertIsNone(self.w.stored_move(WS)); self.assertEqual(self.w.stored_setup(WS),x2d_setup())
    def test_a_project_from_another_printer_is_moved_onto_the_workspaces_setup(self):
        # A project opened from a file made for another machine: its filaments are its own, known by material and colour.
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'})
        self.machine=('Bambu Lab A1','0.4'); self.rows[:]=[{'filament_slot':1,'mixed':False,'preset':'Bambu ABS @BBL A1','type':'ABS','colour':'#101010'}]
        self.objects=[{'index':0,'name':'Case','filament':1}]; self.sent.clear()
        result,text=self.set_setup(router,'X2D')
        self.assertIsNone(text); self.assertEqual(result['moved']['from'],{'machine':'Bambu Lab A1','nozzle_mm':'0.4'})
        now=next(f['filament'] for f in result['filaments'] if f['material']=='ABS')
        self.assertEqual([(r['was'],r['now'],r['source']) for r in result['reassigned']],[(1,now,'ams_ht1')])
    def test_a_slow_printer_switch_is_waited_for(self):
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'})
        router.print_app=FakePrint(self.a1_setup()); self.slow_switch=True; self.sent.clear()
        result,text=self.set_setup(router,'A1')
        self.assertIsNone(text); self.assertEqual(self.machine[0],'Bambu Lab A1')
        names=[name for name,_ in self.sent]
        self.assertLess(names.index('app_wait'),names.index('filament_add'))
    def test_a_part_on_its_objects_filament_follows_it_too(self):
        router=self.router(FakePrint(x2d_setup())); first,_=self.open(router,{'setup':'X2D'})
        pla=next(f for f in first['filaments'] if f['material']=='PLA')
        self.objects=[{'index':0,'name':'Body','filament':pla['filament'],'parts':[{'index':0,'type':'part','filament':pla['filament']},{'index':1,'type':'part','filament':pla['filament']}]}]
        a1=self.a1_setup(); a1['sources'][0]['reel']['colour']=pla['colour']
        router.print_app=FakePrint(a1); self.sent.clear()
        result,_=self.set_setup(router,'A1')
        now=result['reassigned'][0]['now']
        sets=[arguments for name,arguments in self.sent if name=='settings_set' and arguments.get('type')!='printer']
        self.assertEqual(sets,[{'target':'object','object':0,'values':{'extruder':now}},{'target':'part','object':0,'part':0,'values':{'extruder':now}},{'target':'part','object':0,'part':1,'values':{'extruder':now}}])
        self.assertEqual(result['reassigned'][0]['used_by'],['object 0'])
    def test_a_switch_left_on_a_dialog_keeps_its_record(self):
        router=self.router(FakePrint(x2d_setup())); first,_=self.open(router,{'setup':'X2D'})
        pla=next(f['filament'] for f in first['filaments'] if f['material']=='PLA')
        self.objects=[{'index':0,'name':'Body','filament':pla}]
        self.asks=[{'title':'Something else','message':'?','buttons':[{'label':'OK'}]}]
        router.print_app=FakePrint(self.a1_setup())
        _,text=self.set_setup(router,'A1')
        self.assertIn('opened a dialog',text); self.assertIsNotNone(self.w.stored_move(WS))
        # The agent answers the dialog, the switch ends, and the same call finishes the move from the record.
        self.objects=[{'index':0,'name':'Body','filament':1}]
        result,text=self.set_setup(router,'A1')
        self.assertIsNone(text); self.assertEqual(result['reassigned'][0]['was'],pla)
    def test_a_record_of_a_move_that_never_happened_is_not_reused(self):
        router=self.router(FakePrint(x2d_setup())); first,_=self.open(router,{'setup':'X2D'})
        self.w.store_move(WS,{'from':['Bambu Lab X2D','0.4'],'to':['Bambu Lab A1','0.4'],'old':{'1':{'material':'ABS'}},'usage':{'objects':[{'object':9,'filament':1,'parts':[]}],'all':[{'object':9,'name':'Old'}]}})
        result,text=self.set_setup(router,'X2D')
        self.assertIsNone(text); self.assertNotIn('moved',result); self.assertIsNone(self.w.stored_move(WS))
    def test_a_record_is_not_applied_to_a_project_on_a_third_machine(self):
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'})
        self.w.store_move(WS,{'from':['Bambu Lab X2D','0.4'],'to':['Bambu Lab A1','0.4'],'old':{'1':{'material':'ABS'}},'usage':{'objects':[{'object':9,'filament':1,'parts':[]}],'all':[{'object':9,'name':'Old'}]}})
        self.machine=('Bambu Lab P1S','0.4'); self.rows[:]=[{'filament_slot':1,'mixed':False,'preset':'Some PLA','type':'PLA','colour':'#FFFFFF'}]
        self.objects=[{'index':0,'name':'Other','filament':1}]
        result,text=self.set_setup(router,'X2D')
        self.assertIsNone(text); self.assertEqual(result['moved']['from']['machine'],'Bambu Lab P1S')
        self.assertEqual([entry['used_by'] for entry in result['reassigned']+result['unmatched']],[['object 0']])
    def test_a_record_is_not_applied_to_another_project_on_the_same_machine(self):
        router=self.router(FakePrint(x2d_setup())); first,_=self.open(router,{'setup':'X2D'})
        pla=next(f['filament'] for f in first['filaments'] if f['material']=='PLA')
        self.objects=[{'index':0,'name':'Body','filament':pla}]
        router.print_app=FakePrint(self.a1_setup()); self.fail_on='filament_add'
        _,text=self.set_setup(router,'A1'); self.assertIn('not finished',text)
        # Another A1 project is opened in its place before the move is finished.
        self.fail_on=None; self.objects=[{'index':0,'name':'Imported','filament':2}]; self.sent.clear()
        result,text=self.set_setup(router,'A1')
        self.assertIsNone(text); self.assertNotIn('moved',result); self.assertIsNone(self.w.stored_move(WS))
        self.assertEqual([arguments for name,arguments in self.sent if name=='settings_set' and arguments.get('target')],[])
    def test_a_recoloured_filament_is_not_taken_for_the_plans_reel(self):
        before=[{'filament':1,'preset':'P','material':'PLA','product':'Bambu Lab PLA Matte','colour':'#FF0000','reel_id':'red','source':'ams1.slot1'}]
        same=setup_plan.identities([{'filament':1,'preset':'P','material':'PLA','colour':'#ff0000'}],before)
        self.assertEqual(same[1]['reel_id'],'red')
        blue=setup_plan.identities([{'filament':1,'preset':'P','material':'PLA','colour':'#0000FF'}],before)
        self.assertEqual(blue[1],{'material':'PLA','product':None,'colour':'#0000FF','reel_id':None,'source':None})
        new=[{'filament':1,'material':'PLA','product':'Bambu Lab PLA Matte','colour':'#FF0000','reel_id':'red'},{'filament':2,'material':'PLA','product':'Bambu Lab PLA Basic','colour':'#0000FF','reel_id':'blue'}]
        self.assertEqual(setup_plan.carry(blue,new),{1:2}); self.assertEqual(setup_plan.carry(same,new),{1:1})
    def test_a_product_code_decides_between_reels_the_printer_names_alike(self):
        # Seen live: the A1's spool and the X2D's support reel are both reported as product "PLA", white.
        was={1:{'material':'PLA','product':'PLA','product_id':'GFA01','colour':'#FFFFFF','reel_id':None,'source':'external'}}
        new=[{'filament':6,'material':'PLA','product':'PLA','product_id':'GFS05','colour':'#FFFFFF','reel_id':None},
             {'filament':2,'material':'PLA','product':'Bambu Lab PLA Matte','product_id':'GFA01','colour':'#FFFFFF','reel_id':'r'}]
        self.assertEqual(setup_plan.carry(was,new),{1:2})
        self.assertEqual(setup_plan.carry({1:dict(was[1],product_id=None)},new),{1:6})
    def test_the_slicers_suggestion_while_carrying_supports_over_is_declined(self):
        router=self.router(FakePrint(x2d_setup())); first,_=self.open(router,{'setup':'X2D'})
        pla=next(f['filament'] for f in first['filaments'] if f['material']=='PLA')
        self.objects=[{'index':0,'name':'Body','filament':pla}]; self.supports={'support_interface_filament':str(pla)}
        self.suggest=True; router.print_app=FakePrint(self.a1_setup()); self.sent.clear()
        result,text=self.set_setup(router,'A1')
        self.assertIsNone(text)
        self.assertIn(('dialog_answer',{'button':'no','dialog':{'title':'Suggestion'}}),self.sent)
    def test_objects_off_the_new_bed_are_found_on_every_page(self):
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'setup':'X2D'})
        self.outside_pages={0:([{'index':3}],500),500:([{'index':700}],None)}
        router.print_app=FakePrint(self.a1_setup())
        result,text=self.set_setup(router,'A1')
        self.assertIsNone(text); self.assertEqual(result['outside_bed'],[3,700])
    def test_set_setup_needs_an_open_workspace(self):
        router=self.router(FakePrint(x2d_setup()))
        _,text=self.set_setup(router,'X2D'); self.assertIn('not open',text)
        self.open(router,{'setup':'X2D'})
        self.w.close(self.w.slot(WS))
        _,text=self.set_setup(router,'X2D'); self.assertIn('not open',text)
    def test_a_workspace_opened_without_a_setup_can_be_given_one(self):
        # Opened before setups existed: the project's own filaments are matched to the setup's by what they are.
        router=self.router(FakePrint(x2d_setup())); self.open(router,{'printer_model':'x2d'})
        self.assertIsNone(self.w.stored_setup(WS))
        again,_=self.open(router,{'setup':'X2D'}); self.assertIn('slice_set_setup',again['note'])
        self.objects=[{'index':0,'name':'Body','filament':1}]
        result,text=self.set_setup(router,'X2D')
        self.assertIsNone(text); self.assertEqual(self.w.stored_setup(WS)['printer'],'X2D')
        pla=[f['filament'] for f in result['filaments'] if f['material']=='PLA']
        self.assertEqual([(entry['was'],entry['used_by']) for entry in result['reassigned']],[(1,['object 0'])])
        self.assertIn(result['reassigned'][0]['now'],pla)
        self.assertNotIn(('preset_select',{'type':'printer','name':'Bambu Lab X2D 0.4 nozzle'}),self.sent)
    def test_opening_without_a_setup_still_works(self):
        result,_=self.open(self.router(None),{'printer_model':'a1'})
        self.assertEqual(self.backend.printer,('Bambu Lab A1','0.4')); self.assertNotIn('setup',result)

class ReadyPlateTests(unittest.TestCase):
    """slice_ready_plates names a plate's filaments from the workspace's setup and says which reels are elsewhere now."""
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.index=profiles(self.temp.name)
        self.planned=setup_plan.plan(x2d_setup(),self.index)['filaments']
    def tearDown(self): self.temp.cleanup()
    def sliced(self):
        return [{'filament':f['filament'],'material':f['material'],'colour':f['colour'],'name':f'{f["material"]} {f["colour"]}','nozzle':f['nozzle']} for f in self.planned]
    def test_filaments_get_the_planned_source_and_product(self):
        named=setup_plan.name_filaments(self.sliced(),self.planned)
        for row,f in zip(named,self.planned):
            self.assertEqual((row['source'],row['name'],row['reel_id']),(f['source'],f['product'],f['reel_id']))
        own=dict(self.sliced()[0],material='TPU')
        self.assertEqual(setup_plan.name_filaments([own],self.planned),[own])
    def test_a_reel_that_is_elsewhere_now_is_a_difference(self):
        named=setup_plan.name_filaments(self.sliced(),self.planned)
        self.assertEqual(setup_plan.reel_differences(named,self.planned,x2d_setup()),[])
        now=x2d_setup(); moved=next(s for s in now['sources'] if s['source']=='ams1.slot4'); wanted=dict(moved['reel'])
        moved['reel']=reel('PLA','PLA Basic','GFA00','#000000','reel-black')
        difference=setup_plan.reel_differences(named,self.planned,now)
        self.assertEqual(difference,[{'field':'sources.reel','source':'ams1.slot4',
            'current':{'material':'PLA','product':'PLA Basic','colour':'#000000','reel_id':'reel-black'},
            'needed':{key:wanted[key] for key in ('material','product','colour','reel_id')}}])
        moved['reel']=None
        self.assertIsNone(setup_plan.reel_differences(named,self.planned,now)[0]['current'])
        self.assertEqual(setup_plan.reel_differences(named[:0],self.planned,now),[])
        self.assertEqual(setup_plan.reel_differences(named,self.planned,{}),[])
    def test_ready_plates_adds_both_to_prints_check(self):
        from test_protocol import ExportWorkspace
        sliced=self.sliced(); now=x2d_setup()
        next(s for s in now['sources'] if s['source']=='ams1.slot4')['reel']=None
        class Print:
            calls=[]
            def call(self,tool,arguments):
                self.calls.append(tool)
                if tool=='printer_setup': return {'setup':now}
                return {'accepted':True,'reasons':[],'sliced_for':{'build_plate':'textured_pei','filaments':sliced},'differs_from_now':[{'field':'build_plate','current':'engineering','needed':'textured_pei'}]}
        def forward(generation,data,headers):
            request=json.loads(data); name=request['params']['name']
            value={'path':request['params']['arguments']['path']} if name=='export' else {'satisfied':True}
            return 200,json.dumps({'jsonrpc':'2.0','id':1,'result':{'content':[{'type':'text','text':json.dumps(value)}]}}).encode()
        router=Router(ExportWorkspace(x2d_setup()),{},forward,print_app=Print(),filaments=self.index)
        status,body=router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'slice_ready_plates','arguments':{'workspace':WS,'plates':[3]}}}).encode(),{})
        plate=json.loads(json.loads(body)['result']['content'][0]['text'])['plates'][0]
        self.assertEqual(Print.calls,['plate_check','printer_setup'])
        self.assertEqual([f['source'] for f in plate['sliced_for']['filaments']],[f['source'] for f in self.planned])
        self.assertEqual([d['field'] for d in plate['differs_from_now']],['build_plate','sources.reel'])
        self.assertEqual(plate['differs_from_now'][1]['source'],'ams1.slot4')
        # With no time left for another call to Print, the reels are not compared and the plate says so.
        Print.calls=[]; now_s=[0]
        class Late(Print):
            def call(self,tool,arguments):
                now_s[0]=90; return super().call(tool,arguments)
        router=Router(ExportWorkspace(x2d_setup()),{},forward,print_app=Late(),filaments=self.index,clock=lambda: now_s[0])
        status,body=router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'slice_ready_plates','arguments':{'workspace':WS,'plates':[3]}}}).encode(),{})
        plate=json.loads(json.loads(body)['result']['content'][0]['text'])['plates'][0]
        self.assertEqual(Print.calls,['plate_check'])
        self.assertEqual([d['field'] for d in plate['differs_from_now']],['build_plate']); self.assertIn('could not be read',plate['note'])
        self.assertEqual(plate['sliced_for']['filaments'][0]['source'],self.planned[0]['source'])

if __name__=='__main__': unittest.main()
