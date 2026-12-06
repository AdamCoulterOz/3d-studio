"""Recipes: a named intent and the group of slicer settings it stands for.

An agent says what it wants ("support interface in contact with the part") and Slice sets the
settings together, with the values that suit the materials in the project. Pure: no slicer,
no network. The gateway reads the project, asks here what to set, and applies it.
"""

class RecipeError(Exception): pass

# Filament types the slicer treats as support material; a "-S" type is the support version of a material.
SUPPORT_TYPES={'PVA','BVOH','HIPS'}
# (part, interface) pairs of ordinary materials that do not bond, so the interface peels off a zero gap.
NON_BONDING={('PLA','PETG'),('PETG','PLA')}

RECIPES={
    'support_interface_contact':{
        'summary':'Supports whose top layers touch the part with no gap, printed in a filament that does not bond to it, so the supported face comes out smooth and the support peels off.',
        'needs':'An interface filament that does not bond to the part: a support material (such as Bambu Support for PLA/PETG), or PETG under PLA, or PLA under PETG.',
        'options':{'interface':'The filament for the support interface: its number, or the source it is loaded in (like external.right). Left out, the one already set as the support interface filament.',
                   'on_conflict':'overwrite or keep_existing, when the project already changed a setting the recipe sets.'},
        'sets':['enable_support','support_interface_filament','support_interface_not_for_body','support_top_z_distance','support_interface_spacing','support_interface_pattern','independent_support_layer_height','support_interface_top_layers'],
    },
}

def listing():
    return [{'recipe':name,**{key:recipe[key] for key in ('summary','needs','options','sets')}} for name,recipe in sorted(RECIPES.items())]

def is_support(material):
    text=str(material or '').upper()
    return text.endswith('-S') or text in SUPPORT_TYPES
def base_material(material):
    """PLA for PLA, PLA-CF or PLA-S: the plastic a filament type is made of."""
    return str(material or '').upper().split('-')[0].split(' ')[0]

# Top interface layers the recipe turns on when the project has none: with no interface layers there is nothing in the
# interface filament between the support and the part.
INTERFACE_LAYERS='2'

def support_interface_contact(filaments, part_filaments, interface, top_layers=None):
    """The settings for a zero-gap support interface. `filaments` is {number: material}, `part_filaments` the numbers
    the objects print with, `interface` the interface filament's number, `top_layers` the project's
    support_interface_top_layers now: 0 turns the interface off, so the recipe turns it back on."""
    if interface not in filaments: raise RecipeError(f'this project has no filament {interface}; it has {len(filaments)}')
    material=filaments[interface]
    if interface in part_filaments:
        raise RecipeError(f'filament {interface} ({material}) also prints a part, so it would bond to it; give the support interface its own filament')
    parts=sorted({base_material(filaments[number]) for number in part_filaments if number in filaments})
    # A support material is only a support for other materials: a second reel of the part's own material bonds to it.
    if is_support(material) and str(material or '').upper() in {str(filaments[number] or '').upper() for number in part_filaments if number in filaments}:
        raise RecipeError(f'filament {interface} is {material}, the same material as a part, so it would bond to it. '+RECIPES['support_interface_contact']['needs'])
    if not parts: raise RecipeError('the project has no objects yet, so there is no part material to match the interface to; add the model first')
    if not is_support(material):
        bonding=[part for part in parts if (part,base_material(material)) not in NON_BONDING]
        if bonding:
            raise RecipeError(f'filament {interface} is {material}, which bonds to {" and ".join(bonding)}: with no gap the support would not come off. '+RECIPES['support_interface_contact']['needs'])
    values={'enable_support':'1','support_interface_filament':str(interface),'support_interface_not_for_body':'1','support_top_z_distance':'0',
            'support_interface_spacing':'0','support_interface_pattern':'rectilinear_interlaced','independent_support_layer_height':'0'}
    if top_layers is not None and layer_count(top_layers)<1: values['support_interface_top_layers']=INTERFACE_LAYERS
    return values

def layer_count(value):
    """A layer count as the slicer writes it; unreadable counts as none."""
    try: return int(float(str(value).strip()))
    except ValueError: return 0

def same(a, b):
    """Whether two setting values, as the slicer writes them, are the same value."""
    def text(value):
        if isinstance(value,bool): return '1' if value else '0'
        return str(value).strip().lower()
    a,b=text(a),text(b)
    if a==b: return True
    try: return abs(float(a)-float(b))<1e-9
    except ValueError: return {a,b}<={'1','true'} or {a,b}<={'0','false'}

def resolve(values, current, changed, on_conflict=None):
    """What to set. `current` is {key: value now}; `changed` the keys the project changed from its preset.
    Returns (to_set, conflicts, kept): a conflict is a key the project changed to something other than the recipe's value."""
    if on_conflict not in (None,'overwrite','keep_existing'): raise RecipeError('on_conflict is overwrite or keep_existing')
    conflicts=[{'setting':key,'project':current.get(key),'recipe':value} for key,value in values.items()
               if key in changed and key in current and not same(current[key],value)]
    names={c['setting'] for c in conflicts}
    if conflicts and on_conflict is None: return {},conflicts,[]
    kept=sorted(names) if on_conflict=='keep_existing' else []
    to_set={key:value for key,value in values.items() if key not in kept and not (key in current and same(current[key],value))}
    return to_set,conflicts,kept
