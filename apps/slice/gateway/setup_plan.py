"""From a setup to the slicer steps that put a workspace on it.

A setup is the Print app's description of a printer as a job will find it: nozzles
(left or right as seen from the front), build plate, and each filament source with
the nozzle it feeds and the reel on it. Slice asks Print for it (printer_setup) and
turns it into what OrcaSlicer needs, so an agent names a printer and never a preset.
Pure: no slicer, no network.
"""
import json
import os
import re

class SetupError(Exception): pass

# Print's model ids and the OrcaSlicer machines they slice for.
ORCA_MODELS={'a1':'Bambu Lab A1','a1mini':'Bambu Lab A1 mini','h2c':'Bambu Lab H2C','h2d':'Bambu Lab H2D','h2dpro':'Bambu Lab H2D Pro',
             'h2s':'Bambu Lab H2S','p1p':'Bambu Lab P1P','p1s':'Bambu Lab P1S','p2s':'Bambu Lab P2S','x1c':'Bambu Lab X1 Carbon',
             'x1e':'Bambu Lab X1E','x2d':'Bambu Lab X2D'}
NOZZLES=('0.2','0.4','0.6','0.8')
BUILD_PLATES={'textured_pei':'Textured PEI Plate','smooth_pei':'High Temp Plate','engineering':'Engineering Plate','cool':'Cool Plate','supertack':'Supertack Plate'}
FLOWS={'standard':'Standard','high_flow':'High Flow','hybrid':'Hybrid','tpu_high_flow':'TPU High Flow','e3d_high_flow':'E3D High Flow','extra_high_flow':'Extra High Flow'}
NOZZLE_MATERIALS=('hardened_steel','stainless_steel','tungsten_carbide','brass')
# The slicer numbers a two-nozzle printer's extruders from the left, as seen from the front.
EXTRUDERS={'main':1,'left':1,'right':2}

class FilamentIndex:
    """Which filament preset prints a product on a printer, read from the slicer's own profiles."""
    def __init__(self, presets=None):
        # name -> {'product_id', 'material', 'printers'}
        self.presets=presets or {}
    @classmethod
    def load(cls, folder):
        """Reads every filament profile in a vendor's filament folder. A missing folder gives an empty index."""
        raw={}
        try: names=sorted(os.listdir(folder))
        except OSError: return cls()
        for name in names:
            if not name.endswith('.json'): continue
            try:
                with open(os.path.join(folder,name),encoding='utf-8') as f: data=json.load(f)
            except (OSError,ValueError): continue
            if isinstance(data,dict) and isinstance(data.get('name'),str): raw[data['name']]=data
        def inherited(name, key, seen=()):
            data=raw.get(name)
            if data is None or name in seen: return None
            value=data.get(key)
            if value not in (None,'',[]): return value
            parent=data.get('inherits')
            return inherited(parent,key,seen+(name,)) if isinstance(parent,str) else None
        presets={}
        for name,data in raw.items():
            printers=data.get('compatible_printers')
            if data.get('instantiation')!='true' or not isinstance(printers,list): continue
            material=inherited(name,'filament_type')
            if isinstance(material,list): material=material[0] if material else None
            product=inherited(name,'filament_id')
            # The slicer's own profiles carry Bambu's product code in the preset's setting_id (GFSA01_09 is product
            # GFA01); their filament_id can be the slicer's own. The setting_id wins where it has that shape.
            coded=re.fullmatch(r'GFS([A-Z]\d{2})(?:_\d+)?',data.get('setting_id') if isinstance(data.get('setting_id'),str) else '')
            if coded: product='GF'+coded.group(1)
            presets[name]={'product_id':product if isinstance(product,str) else None,'material':material if isinstance(material,str) else None,
                           'printers':{p for p in printers if isinstance(p,str)}}
        return cls(presets)
    def for_product(self, product_id, printer_preset):
        if not product_id: return None
        found=sorted(name for name,p in self.presets.items() if p['product_id']==product_id and printer_preset in p['printers'])
        return found[0] if found else None
    def generic(self, material, printer_preset):
        if not material: return None
        found=sorted(name for name,p in self.presets.items()
                     if name.startswith('Generic ') and (p['material'] or '').upper()==material.upper() and printer_preset in p['printers'])
        # "Generic PLA" before "Generic PLA High Speed": the plainest name is the general one.
        return min(found,key=len) if found else None

def _nozzle_text(value):
    text=f'{value:g}' if isinstance(value,(int,float)) and not isinstance(value,bool) else str(value)
    return text if text in NOZZLES else None

def machine_size(sizes):
    """The nozzle part of a machine: one size when every extruder has it, else each extruder's in order, like 0.6/0.4."""
    sizes=[str(size).strip() for size in sizes]
    return sizes[0] if len(set(sizes))==1 else '/'.join(sizes)

def base_size(size):
    """The first extruder's size from a machine's nozzle part: the size its printer preset is named for."""
    return str(size or '').split('/')[0]

def plan(setup, index, numbers=None):
    """What to do in the slicer for this setup. Raises SetupError when the slicer cannot be put on it.
    `numbers` is {source: filament number} from the setup the project is on now: a source that is still loaded keeps
    its number, so emptying one source does not renumber the rest."""
    if not isinstance(setup,dict): raise SetupError('setup must be a setup from the Print app')
    model=setup.get('model')
    if model not in ORCA_MODELS: raise SetupError(f'the slicer has no machine for printer model {model!r}')
    nozzles=setup.get('nozzles')
    if not isinstance(nozzles,list) or not nozzles or any(not isinstance(n,dict) or n.get('nozzle') not in EXTRUDERS for n in nozzles):
        raise SetupError('the setup names no nozzles')
    nozzles=sorted(nozzles,key=lambda n: EXTRUDERS[n['nozzle']])
    if len(nozzles)>2 or len({EXTRUDERS[n['nozzle']] for n in nozzles})!=len(nozzles): raise SetupError('the setup names a nozzle twice')
    sizes=[_nozzle_text(n.get('diameter_mm')) for n in nozzles]
    if None in sizes: raise SetupError('a nozzle size in the setup is unknown; say which size is fitted, or plan one with printer_setup change')
    # Nozzles of different sizes slice on the first extruder's preset with each extruder's own diameter written in
    # (nozzle_diameter 0.6,0.4 on the 0.6 nozzle preset), as OrcaSlicer's X2D support does.
    printer_preset=f'{ORCA_MODELS[model]} {sizes[0]} nozzle'
    notes=[]
    bed=BUILD_PLATES.get(setup.get('build_plate'))
    if bed is None: notes.append('The setup does not say which build plate is fitted, so the slicer keeps its own; set it before slicing.')
    extruders=[]
    for n in nozzles:
        material=n.get('material') if n.get('material') in NOZZLE_MATERIALS else None
        flow=FLOWS.get(n.get('flow'))
        if material is None: notes.append(f'The {n["nozzle"]} nozzle\'s material is not known, so the slicer keeps its own for it.')
        extruders.append({'extruder':EXTRUDERS[n['nozzle']],'nozzle':n['nozzle'],'material':material,'flow':flow})
    names={n['nozzle'] for n in nozzles}
    filaments=[]; skipped=[]
    keep={source:number for source,number in (numbers or {}).items() if isinstance(source,str) and isinstance(number,int) and not isinstance(number,bool) and number>=1}
    for source in setup.get('sources') or []:
        if not isinstance(source,dict) or not isinstance(source.get('source'),str): continue
        reel=source.get('reel')
        if not isinstance(reel,dict): continue
        feeds=[f for f in source.get('feeds') or [] if f in names]
        if not feeds:
            skipped.append({'source':source['source'],'reason':'it feeds no nozzle of this setup'}); continue
        preset=index.for_product(reel.get('product_id'),printer_preset)
        exact=preset is not None
        if preset is None: preset=index.generic(reel.get('material'),printer_preset)
        if preset is None:
            skipped.append({'source':source['source'],'reason':f'the slicer has no filament preset for {reel.get("product") or reel.get("material") or "this reel"} on {printer_preset}'}); continue
        colour=reel.get('colour') if isinstance(reel.get('colour'),str) and re.fullmatch(r'#[0-9A-Fa-f]{6}',reel['colour']) else None
        filaments.append({'filament':None,'source':source['source'],'nozzle':feeds[0],'extruder':EXTRUDERS[feeds[0]],'preset':preset,
                          'exact_preset':exact,'colour':colour,'reel_id':reel.get('reel_id'),'material':reel.get('material'),'product':reel.get('product'),'product_id':reel.get('product_id')})
    # Kept numbers first; every other source takes the lowest number nothing holds.
    taken=set()
    for filament in filaments:
        number=keep.get(filament['source'])
        if number is not None and number not in taken: filament['filament']=number; taken.add(number)
    free=1
    for filament in filaments:
        if filament['filament'] is None:
            while free in taken: free+=1
            filament['filament']=free; taken.add(free)
    filaments.sort(key=lambda f: f['filament'])
    if not filaments: notes.append('No reel in the setup could be loaded as a filament, so the slicer keeps its default filament.')
    return {'machine':(ORCA_MODELS[model],machine_size(sizes)),'base_nozzle':sizes[0],'nozzle_sizes':sizes,'printer_preset':printer_preset,'build_plate':bed,'extruders':extruders,
            'filaments':filaments,'skipped':skipped,'notes':notes}

def nozzle_type_value(current, variants, extruders):
    """The printer's nozzle_type setting with each extruder's known material written into all of that extruder's variants."""
    values=[v.strip() for v in str(current).split(',')]
    by={e['extruder']:e['material'] for e in extruders if e['material']}
    # A one-nozzle printer has one extruder whatever its variants are called, or when the slicer names none.
    single=len(extruders)==1
    if single and (not isinstance(variants,list) or len(variants)!=len(values)): variants=[None]*len(values)
    if not isinstance(variants,list) or len(variants)!=len(values): return None
    changed=False
    for position,label in enumerate(variants):
        found=re.match(r'extruder (\d+)',str(label))
        number=int(found.group(1)) if found else (1 if single or len(values)==1 else None)
        if number in by and values[position]!=by[number]: values[position]=by[number]; changed=True
    return ','.join(values) if changed else None

def steps(planned, nozzle_type=None, have=1):
    """The slicer calls, in order, as (tool, arguments). `nozzle_type` is the settings_get item for that key, read first;
    `have` is how many filaments the project holds now, so running the steps again adds none twice."""
    calls=[]
    if planned['build_plate']: calls.append(('project_set_settings',{'values':{'curr_bed_type':planned['build_plate']}}))
    printer={}
    if isinstance(nozzle_type,dict):
        value=nozzle_type_value(nozzle_type.get('value',''),(nozzle_type.get('meta') or {}).get('variants'),planned['extruders'])
        if value: printer['nozzle_type']=value
    # Each extruder's own size, when they differ, or when the caller says the project on this preset has other sizes
    # (write_sizes: going from 0.6/0.4 back to 0.6 on the same preset).
    sizes=planned.get('nozzle_sizes') or []
    if len(sizes)>1 and (len(set(sizes))>1 or planned.get('write_sizes')): printer['nozzle_diameter']=','.join(sizes)
    flows=[e['flow'] for e in planned['extruders']]
    if all(flows): printer['nozzle_volume_type']=','.join(flows)
    if printer: calls.append(('settings_set',{'type':'printer','values':printer}))
    for filament in planned['filaments']:
        while filament['filament']>have: calls.append(('filament_add',{})); have+=1
        calls.append(('preset_select',{'type':'filament','name':filament['preset'],'filament_slot':filament['filament']}))
        if filament['colour']: calls.append(('filament_set_colour',{'filament_slot':filament['filament'],'colour':filament['colour']}))
    if len(planned['extruders'])>1 and planned['filaments']:
        # One extruder per filament of the project. A filament the setup does not load stays in the project and is given the first extruder.
        by={f['filament']:f['extruder'] for f in planned['filaments']}
        calls.append(('plate_set_settings',{'values':{'filament_map_mode':'Manual','filament_map':[by.get(number,1) for number in range(1,have+1)]}}))
    return calls

def summary(planned):
    """What the agent is told: which filament number is which source and nozzle, and anything left undone."""
    return {'filaments':[{key:f[key] for key in ('filament','source','nozzle','material','product','colour','reel_id')} for f in planned['filaments']],
            **({'not_loaded':planned['skipped']} if planned['skipped'] else {}), **({'notes':planned['notes']} if planned['notes'] else {})}

def _same(a, b): return str(a or '').strip().lower()==str(b or '').strip().lower()
def _reel_view(reel): return {key:reel.get(key) for key in ('material','product','colour','reel_id')}

def identities(rows, before):
    """What each filament of a project is, before it moves to another printer: {number: {material, product, colour,
    reel_id, source}}. `rows` are the project's filaments ({filament, preset, material, colour}); `before` the filaments
    of the plan the workspace was on. A number whose preset or colour is not the plan's is the project's own: only its material
    and colour are known."""
    known={f['filament']:f for f in before or []}; found={}
    for row in rows:
        match=known.get(row['filament'])
        # A preset names a profile, not a reel: the plan's reel is trusted only while the project still shows its colour.
        if match and match['preset']==row.get('preset') and (not match.get('colour') or not row.get('colour') or _same(match['colour'],row['colour'])): found[row['filament']]={key:match.get(key) for key in ('material','product','product_id','colour','reel_id','source')}
        else: found[row['filament']]={'material':row.get('material'),'product':None,'colour':row.get('colour'),'reel_id':None,'source':None}
    return found

def carry(old, filaments):
    """Which filament of the new setup takes over from each old one: {old number: new number, or None when nothing fits}.
    The same reel first, then the same product in the same colour (by the maker's product code, else by name), then the
    same material and colour, then the material."""
    colour=lambda was,f: bool(was.get('colour')) and _same(was['colour'],f.get('colour'))
    # Two reels the printer both calls "PLA" can be different products; their codes say so when both are known.
    other=lambda was,f: bool(was.get('product_id')) and bool(f.get('product_id')) and not _same(was['product_id'],f['product_id'])
    tests=(lambda was,f: bool(was.get('reel_id')) and was['reel_id']==f.get('reel_id'),
           lambda was,f: bool(was.get('product_id')) and _same(was['product_id'],f.get('product_id')) and colour(was,f),
           lambda was,f: bool(was.get('product')) and _same(was['product'],f.get('product')) and not other(was,f) and colour(was,f),
           lambda was,f: bool(was.get('material')) and _same(was['material'],f.get('material')) and bool(was.get('colour')) and _same(was['colour'],f.get('colour')),
           lambda was,f: bool(was.get('material')) and _same(was['material'],f.get('material')))
    return {number:next((f['filament'] for test in tests for f in filaments if test(was,f)),None) for number,was in old.items()}

def name_filaments(sliced, planned):
    """A sliced plate's filaments (Print's plate_check `sliced_for.filaments`) with the source and product the workspace's
    setup planned for each number. A filament whose material or colour is not what the setup holds on that number is left
    as it is: the project brought its own."""
    by={f['filament']:f for f in planned}; named=[]
    for row in sliced if isinstance(sliced,list) else []:
        if not isinstance(row,dict): continue
        match=by.get(row.get('filament'))
        if match and _same(match['material'],row.get('material')) and (not match['colour'] or not row.get('colour') or _same(match['colour'],row['colour'])):
            row=dict(row,source=match['source'],reel_id=match['reel_id'],**({'name':match['product']} if match['product'] else {}))
        named.append(row)
    return named

def reel_differences(named, planned, current):
    """What must be loaded before a plate prints: each source the plate's filaments were planned on whose reel on the
    printer now is another one. `named` is name_filaments' result; `current` is the printer's setup as it is now."""
    by={f['source']:f for f in planned}
    # A setup that could not be read says nothing about what is loaded, so it gives no differences.
    if not isinstance(current,dict) or not isinstance(current.get('sources'),list): return []
    now={s['source']:s.get('reel') for s in current['sources'] if isinstance(s,dict) and isinstance(s.get('source'),str)}
    differences=[]
    for row in named:
        wanted=by.get(row.get('source')) if isinstance(row,dict) else None
        if wanted is None: continue
        loaded=now.get(wanted['source']); loaded=loaded if isinstance(loaded,dict) else None
        if loaded is not None:
            if wanted['reel_id'] and loaded.get('reel_id'): same=wanted['reel_id']==loaded['reel_id']
            else: same=all(_same(wanted[key],loaded.get(key)) for key in ('material','product','colour'))
            if same: continue
        differences.append({'field':'sources.reel','source':wanted['source'],'current':_reel_view(loaded) if loaded else None,'needed':_reel_view(wanted)})
    return differences
