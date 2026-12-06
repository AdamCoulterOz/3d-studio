"""slice_recipe: what a recipe sets for the project's materials, its conflicts, and the dialog it answers."""
import json
import tempfile
import unittest
from pathlib import Path
import recipes
from protocol import Router
from recipes import RecipeError
from studio_store import StudioStore
from test_protocol import Backend, WS
from test_setup import profiles, x2d_setup
from test_studio import make_workspace
from workspace import Workspace

DEFAULTS={'enable_support':'0','support_interface_filament':'0','support_interface_not_for_body':'1','support_top_z_distance':'0.2',
          'support_interface_spacing':'0.5','support_interface_pattern':'auto','independent_support_layer_height':'1','support_interface_top_layers':'2'}

class RecipeTests(unittest.TestCase):
    def test_a_support_material_or_a_non_bonding_pair_gets_a_zero_gap(self):
        for filaments in ({1:'PLA',2:'PLA-S'},{1:'PLA',2:'PETG'},{1:'PETG',2:'PLA'},{1:'ABS',2:'HIPS'},{1:'PLA-CF',2:'PETG'}):
            values=recipes.support_interface_contact(filaments,{1},2)
            self.assertEqual((values['support_top_z_distance'],values['support_interface_spacing'],values['support_interface_filament']),('0','0','2'))
            self.assertEqual(set(values),set(recipes.RECIPES['support_interface_contact']['sets'])-{'support_interface_top_layers'})
    def test_interface_layers_turned_off_are_turned_back_on(self):
        for now,expected in (('0','2'),(0,'2'),('',"2"),('2',None),('3',None),(None,None)):
            self.assertEqual(recipes.support_interface_contact({1:'PLA',2:'PLA-S'},{1},2,now).get('support_interface_top_layers'),expected,now)
    def test_materials_that_bond_are_refused(self):
        for filaments,parts,interface,words in (({1:'PLA',2:'PLA'},{1},2,'bonds to PLA'),({1:'ABS',2:'PETG'},{1},2,'bonds to ABS'),({1:'PLA',2:'PLA-S'},{1,2},2,'also prints a part'),
                                                ({1:'PLA'},{1},3,'no filament 3'),({1:'HIPS',2:'HIPS'},{1},2,'same material as a part'),({1:'PLA-S',2:'PLA-S'},{1},2,'same material as a part'),({1:'PLA',2:'PLA-S'},set(),2,'no objects yet'),({1:'PLA',2:'ABS',3:'PETG'},{1,2},3,'bonds to ABS')):
            with self.assertRaises(RecipeError) as raised: recipes.support_interface_contact(filaments,parts,interface)
            self.assertIn(words,str(raised.exception))
    def test_values_compare_as_the_slicer_writes_them(self):
        for a,b in (('0','0.0'),(True,'1'),('false','0'),('Auto','auto'),(0.2,'0.20')): self.assertTrue(recipes.same(a,b),(a,b))
        for a,b in (('0','0.2'),('auto','grid'),('1','0')): self.assertFalse(recipes.same(a,b),(a,b))
    def test_a_setting_the_project_changed_is_a_conflict(self):
        values=recipes.support_interface_contact({1:'PLA',2:'PLA-S'},{1},2)
        to_set,conflicts,kept=recipes.resolve(values,DEFAULTS,set())
        self.assertEqual((conflicts,kept),([],[])); self.assertEqual(set(to_set),set(values)-{'support_interface_not_for_body'})
        current=dict(DEFAULTS,support_interface_pattern='concentric',support_interface_filament='2'); changed={'support_interface_pattern','support_interface_filament'}
        to_set,conflicts,kept=recipes.resolve(values,current,changed)
        self.assertEqual((to_set,kept),({},[])); self.assertEqual(conflicts,[{'setting':'support_interface_pattern','project':'concentric','recipe':'rectilinear_interlaced'}])
        to_set,_,kept=recipes.resolve(values,current,changed,'keep_existing')
        self.assertEqual(kept,['support_interface_pattern']); self.assertNotIn('support_interface_pattern',to_set); self.assertNotIn('support_interface_filament',to_set)
        to_set,_,kept=recipes.resolve(values,current,changed,'overwrite')
        self.assertEqual((to_set['support_interface_pattern'],kept),('rectilinear_interlaced',[]))
        with self.assertRaises(RecipeError): recipes.resolve(values,current,changed,'merge')
    def test_every_recipe_is_listed(self):
        self.assertEqual([entry['recipe'] for entry in recipes.listing()],sorted(recipes.RECIPES))

class RecipeToolTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); base=Path(self.temp.name)
        self.studio_root=base/'workspaces'; make_workspace(self.studio_root,WS)
        (base/'profiles').mkdir(); self.index=profiles(base/'profiles')
        self.w=Workspace(Backend(base/'art'),studio=StudioStore(self.studio_root)); self.sent=[]
        self.rows=[{'filament_slot':1,'mixed':False,'preset':'Bambu PLA Matte @BBL X2D 0.4 nozzle','type':'PLA'},{'filament_slot':2,'mixed':False,'preset':'Bambu Support For PLA @BBL X2D 0.4 nozzle','type':'PLA-S'}]
        self.current=dict(DEFAULTS); self.changed=[]; self.dialog=True; self.objects=[{'index':0,'filament':1}]; self.pages=None
        self.router=Router(self.w,{('tools/list',False):{'tools':[]},('initialize',False):{},('server/discover',True):{},('tools/list',True):{'tools':[]}},self.forward,studio_root=self.studio_root,filaments=self.index)
        self.w.open_studio(WS)
    def tearDown(self): self.temp.cleanup()
    def forward(self, generation, data, headers):
        call=json.loads(data)['params']; name,args=call['name'],call['arguments']; self.sent.append((name,args))
        if name=='filament_list': value={'filaments':self.rows}
        elif name=='settings_get': value={'items':[{'key':key} for key in self.changed]} if args.get('compare') else {'items':[{'key':key,'value':self.current[key]} for key in args['keys']]}
        elif name=='object_list':
            page=self.pages[args.get('offset',0)] if self.pages else (self.objects,None)
            value={'plates':[{'index':0,'objects':page[0]}],'outside':[],**({'next_offset':page[1]} if page[1] else {})}
        elif name=='settings_set':
            self.current.update(args['values'])
            value={'status':'blocked_by_dialog','job':'j1','dialogs':[{'title':'Suggestion','message':'Change these settings automatically?'}]} if self.dialog else {'applied':args['values']}
        elif name=='app_wait': value={'applied':{}}
        else: value={}
        return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps(value)}]}}).encode()
    def call(self, name, arguments):
        status,raw=self.router.handle(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':arguments}}).encode(),{})
        result=json.loads(raw)['result']; text=result['content'][0]['text']
        return text if result.get('isError') else json.loads(text)
    def test_the_recipe_sets_the_group_and_answers_the_slicers_own_offer(self):
        result=self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2}})
        self.assertTrue(result['applied']); self.assertEqual(result['interface'],{'filament':2,'material':'PLA-S'})
        self.assertEqual(result['set']['support_top_z_distance'],'0'); self.assertEqual(result['kept'],[])
        self.assertEqual(result['dialogs_answered'],[{'dialog':'Suggestion','message':'Change these settings automatically?','answer':'no'}])
        names=[name for name,_ in self.sent]
        self.assertEqual(names[-3:],['settings_set','dialog_answer','app_wait'])
        self.assertEqual(self.sent[-2][1],{'button':'no','dialog':{'title':'Suggestion'}})
        self.assertEqual(self.current['support_interface_filament'],'2')
    def test_no_interface_layers_is_never_kept(self):
        self.current['support_interface_top_layers']='0'; self.changed=['support_interface_top_layers']
        result=self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2,'on_conflict':'keep_existing'}})
        self.assertTrue(result['applied']); self.assertEqual(result['set']['support_interface_top_layers'],'2'); self.assertEqual(result['kept'],[])
        self.assertEqual(self.current['support_interface_top_layers'],'2')
    def test_a_conflict_changes_nothing_until_told(self):
        self.current['support_interface_pattern']='concentric'; self.changed=['support_interface_pattern']
        result=self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2}})
        self.assertFalse(result['applied']); self.assertEqual([c['setting'] for c in result['conflicts']],['support_interface_pattern'])
        self.assertNotIn('settings_set',[name for name,_ in self.sent])
        result=self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2,'on_conflict':'keep_existing'}})
        self.assertEqual(result['kept'],['support_interface_pattern']); self.assertEqual(self.current['support_interface_pattern'],'concentric')
    def test_the_named_interface_replaces_one_the_project_set(self):
        # Filament 1 prints the part: keeping it as the interface under a zero gap would bond the support to the part.
        self.current['support_interface_filament']='1'; self.changed=['support_interface_filament']; self.dialog=False
        result=self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2,'on_conflict':'keep_existing'}})
        self.assertTrue(result['applied']); self.assertEqual(result['kept'],[]); self.assertEqual(self.current['support_interface_filament'],'2')
        self.current['support_interface_filament']='1'
        result=self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2}})
        self.assertTrue(result['applied']); self.assertEqual(self.current['support_interface_filament'],'2')
    def test_an_objects_own_value_for_a_recipe_setting_is_refused(self):
        # slice_assign {object, role: support_interface} gives an object its own interface filament, which would win.
        self.objects=[{'index':0,'filament':1,'overrides':['support_interface_filament','wall_loops']}]
        refused=self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2}})
        self.assertIn('object 0 has its own support_interface_filament',refused); self.assertNotIn('wall_loops',refused)
        self.assertNotIn('settings_set',[name for name,_ in self.sent])
    def test_objects_on_later_pages_are_checked_too(self):
        self.rows[1]=dict(self.rows[1],type='PETG',preset='Bambu PETG Matte @BBL X2D 0.4 nozzle'); self.rows.append(dict(self.rows[1],filament_slot=3))
        self.pages={0:([{'index':0,'filament':1}],500),500:([{'index':500,'filament':3}],None)}
        result=self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2}})
        self.assertIn('same material as a part',result); self.assertNotIn('settings_set',[name for name,_ in self.sent])
        self.assertEqual([args.get('offset',0) for name,args in self.sent if name=='object_list'],[0,500])
        self.pages={0:([{'index':0,'filament':1}],500),500:([{'index':500,'filament':1}],500)}
        self.assertIn('too many objects',self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2}}))
    def test_a_parts_own_filament_counts_as_a_part_material(self):
        self.objects=[{'index':0,'filament':1,'parts':[{'type':'part','filament':2}]}]
        self.assertIn('also prints a part',self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2}}))
    def test_the_interface_defaults_to_the_one_already_set_and_refusals_are_plain(self):
        self.assertIn('say which filament',self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact'}))
        self.current['support_interface_filament']='2'; self.dialog=False
        self.assertTrue(self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact'})['applied'])
        self.assertIn('also prints a part',self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':1}}))
        self.assertIn('recipe is one of',self.call('slice_recipe',{'workspace':WS,'recipe':'draft'}))
        self.assertIn('no filament of this project is loaded from external.right',self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':'external.right'}}))
        self.assertEqual([entry['recipe'] for entry in self.call('slice_recipes',{})['recipes']],['support_interface_contact'])
    def test_a_change_still_running_is_not_reported_as_applied(self):
        original=self.forward; waits=[]
        def slow(generation,data,headers):
            call=json.loads(data)['params']
            if call['name']=='settings_set' or (call['name']=='app_wait' and not waits.append(1) and len(waits)<=self.slow_waits):
                return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps({'status':'running','job':'j7'})}]}}).encode()
            return original(generation,data,headers)
        self.router.forward=slow; self.slow_waits=0
        self.assertTrue(self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2}})['applied'])
        waits.clear(); self.slow_waits=5
        result=self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2}})
        self.assertEqual((result['applied'],result['job']),(False,'j7')); self.assertIn('app_wait',result['note'])
    def test_an_unexpected_dialog_still_goes_back_to_the_agent(self):
        original=self.forward
        def other(generation,data,headers):
            call=json.loads(data)['params']
            if call['name']=='settings_set':
                return 200,json.dumps({'result':{'content':[{'type':'text','text':json.dumps({'status':'blocked_by_dialog','job':'j1','dialogs':[{'title':'Spiral mode'}]})}]}}).encode()
            return original(generation,data,headers)
        self.router.forward=other
        self.assertIn('opened a dialog',self.call('slice_recipe',{'workspace':WS,'recipe':'support_interface_contact','options':{'interface':2}}))

if __name__=='__main__': unittest.main()
