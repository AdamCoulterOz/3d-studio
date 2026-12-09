"""MCP metadata and exclusive-workspace policy for a single Orca GUI."""
import copy
import json
import math
import os
import threading
import time
import setup_plan
import recipes
from print_client import PrintRefused, PrintUnavailable
from setup_plan import NOZZLES, ORCA_MODELS
from workspace import WorkspaceError, _ExportUnsettled

# The private native gateway has a 120-second socket deadline.  A composite
# handoff must leave time to turn a bounded native timeout into a response with
# already-published receipts, rather than losing the whole request at the edge.
COMPOSITE_DEADLINE_SECONDS=105
# The Print app answers a plate check well inside this; a check that would start later is left for the agent.
PRINT_CHECK_SECONDS=35
# Pages of 500 objects read before a check of the whole project gives up.
OBJECT_PAGES=40
# Dialogs in a row one slicer call may raise and have answered for it.
DIALOG_ROUNDS=8
DIALOG_WAIT_SECONDS=5
class _SlicerRefused(WorkspaceError):
    """The slicer answered a call with a refusal: the call did nothing."""
# The pinned Orca MCP build rejects native `wait` requests over 50 seconds.
# Keep the public control schema honest so the composite never turns a caller's
# otherwise valid request into a native validation error.
NATIVE_WAIT_MAX_SECONDS=50

# Orca's MCP work renamed its first public tool set.  The hosted gateway keeps
# accepting the small, documented subset that earlier clients can have cached,
# but does not attempt to emulate the entire old API.  Translation happens only
# when the launched engine advertises the replacement and only for an argument
# shape whose equivalent is explicit in that engine's schema.
_RENAMED_NATIVE_TOOLS={
    'wait':'app_wait',
    'get_app_state':'app_state',
    'save_project':'project_save',
    'open_files':'project_open',
    'export':'project_export',
    'slice':'plate_slice',
    'get_slice_stats':'plate_slice_stats',
}

def native_tool_call(native_tools, name, arguments):
    """Return the engine call for a narrowly compatible legacy request.

    `native_tools` comes from that running engine's tools/list result.  Keeping
    the original call when it is advertised preserves the pre-rename engines.
    An unknown or wider legacy shape is deliberately forwarded unchanged so the
    engine reports its own validation error instead of this bridge guessing.
    """
    arguments=dict(arguments)
    if not native_tools or name in native_tools:
        return name,arguments
    replacement=_RENAMED_NATIVE_TOOLS.get(name)
    if replacement not in native_tools:
        return name,arguments
    if name in ('wait','get_app_state','save_project','export','get_slice_stats'):
        return replacement,arguments
    if name=='slice':
        # Current `plate_slice` calls its selector `plates`; accept the old
        # singular spelling only where it has the same integer meaning.
        if 'plate' in arguments:
            if 'plates' in arguments or not isinstance(arguments['plate'],int) or isinstance(arguments['plate'],bool):
                return name,arguments
            arguments['plates']=arguments.pop('plate')
        return replacement,arguments
    if name=='open_files':
        paths=arguments.get('paths')
        if (set(arguments)-{'paths','as','discard_changes'} or not isinstance(paths,list)
                or len(paths)!=1 or not isinstance(paths[0],str)
                or arguments.get('as')!='project'):
            return name,arguments
        translated={'path':paths[0]}
        if 'discard_changes' in arguments:
            translated['discard_changes']=arguments['discard_changes']
        return replacement,translated
    return name,arguments

INSTRUCTIONS = ('3D Studio\'s Slice app: a hosted OrcaSlicer. It works on a 3D Studio workspace by its ID (like bracket-7k2p, from the Workspace app). '
                'slice_open opens the slicer on that workspace for a setup (a printer as it is now, or a planned one), which Slice reads from the Print app and applies itself; pass the same workspace to every Orca tool. '
                'slice_add_models adds workspace model files (sources/, design/ or slice/) to the project by their workspace paths; slice_take_file copies a .3mf project next to the slicer and returns the file path for project_open. '
                'When the plates are sliced, slice_ready_plates saves each chosen plate in the workspace\'s slice/ folder and has the Print app check it; slice_save_project keeps the project there too. '
                'Save the project and wait for jobs before slice_close. Slice never prints: printing is the Print app\'s job.')

WORKSPACE={'type':'string','maxLength':48,'description':'The 3D Studio workspace ID, from the Workspace app (like bracket-7k2p).'}
# Orca's own printing commands. Printing belongs to the Print app, so the slicer offers none of them.
HIDDEN_NATIVE={'print_start','printer_send','printer_test_host','printer_status','print_pause','print_resume','print_stop'}
# Raw slicer tools whose jobs the intent tools do (slice_open, slice_set_setup, slice_assign,
# slice_ready_plates, slice_save_project). They stay off the tool list so a caller reasons about
# the setup and not about slots, presets and server paths; tool_call still reaches each one.
UNLISTED_NATIVE={'filament_add','filament_delete','filament_set_colour','filament_sync_ams','filament_install','filament_uninstall',
                 'printer_install','printer_uninstall','preset_migrate_filaments','preset_sync','preset_export','preset_import',
                 'project_export','project_save'}
SETUP={'description':'A printer name (its current setup), or {printer, change} for a planned one.','oneOf':[{'type':'string','maxLength':80},{'type':'object','properties':{'printer':{'type':'string','maxLength':80},'change':{'type':'object'}},'required':['printer'],'additionalProperties':False}]}
CONTROL = [
 {'name':'slice_open','description':'Open the slicer on a 3D Studio workspace, from its last checkpoint if it was sliced before. The slicer holds one workspace at a time and closes it after 15 minutes without a call. setup says what to slice for: a printer\'s name for the printer as it is now, or {printer, change} for a planned setup, exactly as the Print app\'s printer_setup takes them. Slice asks Print for that setup itself and, on a workspace opened for the first time, puts the slicer on it: the machine, the build plate, each nozzle\'s material and flow, and one filament for every reel in the setup, with its preset, colour and nozzle. The reply lists which filament number is which source, and the setup the workspace is sliced for. A workspace opened before keeps its own setup, and the reply gives that setup and its filament numbers again.', 'inputSchema':{'type':'object','properties':{'workspace':WORKSPACE,'setup':SETUP,'printer_model':{'type':'string','enum':sorted(ORCA_MODELS),'description':'Without setup: the target printer\'s model, to start a new workspace on that machine with nothing else set.'},'nozzle':{'type':'string','enum':list(NOZZLES),'description':'Without setup: nozzle diameter in mm. Default 0.4.'}},'required':['workspace'],'additionalProperties':False}},
 {'name':'slice_status','description':'Whether the slicer is busy and, with workspace, whether that workspace is the open one and has a checkpoint.', 'inputSchema':{'type':'object','properties':{'workspace':WORKSPACE},'additionalProperties':False}},
 {'name':'slice_take_file','description':'Copy a file of the open workspace (sources/, design/ or slice/; an STL, STEP, 3MF or other model) next to the slicer and return its file path for project_open or project_import. The slicer works on the copy, so the workspace\'s own file never changes.', 'inputSchema':{'type':'object','properties':{'workspace':WORKSPACE,'path':{'type':'string','maxLength':300,'description':'The file\'s path in the workspace, like design/bracket/bracket.step or sources/stand.3mf.'}},'required':['workspace','path'],'additionalProperties':False}},
 {'name':'slice_ready_plates','description':'Make sliced plates ready for the Print app. Saves each chosen plate (numbered from 1, as the slicer shows them) in the workspace\'s slice/ folder as <name>-plate-<N>.gcode.3mf, then has Print check it against the printer this workspace was set up for. Each plate returns its plate number and path (pass both to Print\'s queue_add as plate and studio_path), accepted (whether Print will queue it), reasons when not, sliced_for (plate, nozzles, estimate, and each filament with the source and product this workspace\'s setup planned it on) and differs_from_now (what the person must change on the printer first: build plate, nozzle size, and each source that now holds another reel). validated is false when Print could not be asked: the file is saved, check it later with Print\'s plate_check. A plate saved before is never replaced or removed: a changed plate gets a new file name, the same bytes return the file already there. Plates that could not be saved come back under failures. It never prints.', 'inputSchema':{'type':'object','properties':{'workspace':WORKSPACE,'plates':{'type':'array','minItems':1,'maxItems':32,'items':{'type':'integer','minimum':1},'uniqueItems':True,'description':'Plate numbers to make ready, from 1.'},'name':{'type':'string','maxLength':80,'description':'Short file name for the plates, like bracket. Default plate.'}},'required':['workspace','plates'],'additionalProperties':False}},
 {'name':'slice_set_setup','description':'Change what an open workspace is sliced for, without starting again: another build plate, another nozzle material or flow, or other filaments loaded. setup is a printer name (its setup as it is now) or {printer, change} for a planned one, as slice_open takes it. Objects, plates and process settings stay. Each filament number is put on what the new setup loads; changed_filaments lists the numbers that now hold something else, and objects assigned to those numbers print with the new filament. Filaments the new setup no longer loads stay in the project and are listed as unused. A setup for another printer or nozzle size moves the project there: the slicer is put on that machine, the changed process settings go along, and every object, part and support is put back on the filament of the new setup that matches what it printed with (the same reel, else the same product and colour, else the material). The reply then has moved {from, to}, process_preset, reassigned (was, now, used_by), unmatched (filaments nothing in the new setup matches: assign those with slice_assign), outside_bed (objects off the new bed) and move_notes. A workspace that was opened without a setup takes its first one here, answered the same way. If it stops part way, call it again with the same setup.', 'inputSchema':{'type':'object','properties':{'workspace':WORKSPACE,'setup':SETUP},'required':['workspace','setup'],'additionalProperties':False}},
 {'name':'slice_assign','description':'Say which filament prints what. Each entry names a filament and what it is for: an object (and optionally one part of it), or with role the supports or the support interface (of one object, or of the whole project when no object is named). A filament is its number from slice_open, or the source it is loaded in, like ams1.slot4. Reply: each assignment with the filament number, its source and the nozzle it prints from. All entries are checked before any is applied.', 'inputSchema':{'type':'object','properties':{'workspace':WORKSPACE,'assign':{'type':'array','minItems':1,'maxItems':64,'items':{'type':'object','additionalProperties':False,'properties':{'filament':{'description':'The filament number from slice_open (from 1), or the source it is loaded in, like ams1.slot4 or external.left.','oneOf':[{'type':'integer','minimum':1},{'type':'string','maxLength':40}]},'object':{'type':'integer','minimum':0,'description':'Object index from object_list.'},'object_id':{'type':'integer','minimum':0,'description':'The object\'s id in object_list, instead of object.'},'part':{'type':'integer','minimum':0,'description':'Part index in the object, to give one part its own filament.'},'part_id':{'type':'integer','minimum':0,'description':'The part\'s id in object_list, instead of part.'},'role':{'type':'string','enum':['model','support','support_interface'],'description':'What the filament prints: the model itself (default), the supports, or the layers where supports touch the model.'}},'required':['filament']}}},'required':['workspace','assign'],'additionalProperties':False}},
 {'name':'slice_recipes','description':'List the recipes slice_recipe takes: each one\'s name, what it is for, what it needs, its options and the settings it sets.', 'inputSchema':{'type':'object','properties':{},'additionalProperties':False}},
 {'name':'slice_recipe','description':'Apply a recipe: a named intent that sets a group of process settings together, with values that suit the materials in the project (slice_recipes lists them). It reads the project first and refuses when the materials do not suit the recipe. If the project already changed a setting the recipe sets, nothing is changed and the conflicts are returned: call again with options.on_conflict overwrite or keep_existing. Reply: applied, the settings it set (set), those it left as the project had them (kept), and any dialog the slicer raised with the answer given.', 'inputSchema':{'type':'object','properties':{'workspace':WORKSPACE,'recipe':{'type':'string','enum':sorted(recipes.RECIPES),'description':'The recipe\'s name.'},'options':{'type':'object','properties':{'interface':{'description':'support_interface_contact: the support interface filament, by number (from 1) or by the source it is loaded in, like external.right. Default: the one already set.','oneOf':[{'type':'integer','minimum':1},{'type':'string','maxLength':40}]},'on_conflict':{'type':'string','enum':['overwrite','keep_existing'],'description':'What to do with a setting the project already changed: take the recipe\'s value, or keep the project\'s.'}},'additionalProperties':False}},'required':['workspace','recipe'],'additionalProperties':False}},
 {'name':'slice_add_models','description':'Add model files of the open workspace (STL, STEP, OBJ, 3MF and the like, from sources/, design/ or slice/) to the project as new objects, by their paths in the workspace. Slice copies each file and imports the copy itself, taking the slicer\'s defaults for a STEP file\'s mesh. A .3mf adds its objects only, not its settings. The reply gives how many objects were added, the project\'s object names, and any prompt it answered.', 'inputSchema':{'type':'object','properties':{'workspace':WORKSPACE,'paths':{'type':'array','minItems':1,'maxItems':32,'items':{'type':'string','maxLength':300},'uniqueItems':True,'description':'The files\' paths in the workspace, like design/bracket/bracket.step or sources/stand.stl.'}},'required':['workspace','paths'],'additionalProperties':False}},
 {'name':'slice_save_project','description':'Save the slicer project (models, plates, settings and filaments, not sliced) in the workspace\'s slice/ folder as <name>.3mf, so the job can be opened again with project_open after slice_take_file. An earlier save is never replaced: a changed project gets a new file name.', 'inputSchema':{'type':'object','properties':{'workspace':WORKSPACE,'name':{'type':'string','maxLength':80,'description':'Short file name, like bracket. Default project.'}},'required':['workspace'],'additionalProperties':False}},
 {'name':'slice_close','description':'Checkpoint the open workspace and close the slicer. Save first; work still running may be lost. The reply has closed and checkpointed; unfinished_outcome: unknown is added only when no checkpoint was made.', 'inputSchema':{'type':'object','properties':{'workspace':WORKSPACE},'required':['workspace'],'additionalProperties':False}},
]


class Router:
    def __init__(self, workspace, cache, forward, clock=time.monotonic, studio_root=None, print_app=None, filaments=None):
        self.workspace,self.cache,self.forward,self.clock=workspace,cache,forward,clock
        # The Print app (app-to-app) and the slicer's own filament profiles; both optional, and slice_open says so when a setup needs them.
        self.print_app,self.filaments=print_app,filaments or setup_plan.FilamentIndex()
        # One setup is applied at a time: two at once would each add the filaments.
        self.applying=threading.Lock()
        # Orca never reads or writes the shared workspaces directly, only copies.
        self.studio_root=os.path.realpath(studio_root) if studio_root else None
        catalog=cache.get(('tools/list',False),{})
        tools=catalog.get('tools') if isinstance(catalog,dict) else None
        self.native_tools={tool.get('name') for tool in tools if isinstance(tool,dict) and isinstance(tool.get('name'),str)} if isinstance(tools,list) else set()
    def _names_shared_path(self, value):
        """Whether any string in a native call's arguments names a path inside the shared workspaces,
        however it is spelled (doubled slashes, dot segments, links, a file: URL)."""
        if not self.studio_root: return False
        if isinstance(value,dict): return any(self._names_shared_path(item) for item in value.values())
        if isinstance(value,list): return any(self._names_shared_path(item) for item in value)
        if not isinstance(value,str) or '/' not in value: return False
        text=value[len('file://'):] if value.startswith('file://') else value
        if not text.startswith('/'): return False
        resolved=os.path.realpath(text)
        return resolved==self.studio_root or resolved.startswith(self.studio_root+os.sep)
    @staticmethod
    def result(req,result,modern):
        if modern: result=dict(result,resultType='complete')
        return {'jsonrpc':'2.0','id':req.get('id'),'result':result}
    @staticmethod
    def error(req,message): return {'jsonrpc':'2.0','id':req.get('id'),'error':{'code':-32600,'message':message}}
    @staticmethod
    def _native_headers(headers,name,timeout_s):
        # Do not forward the outer control-tool name to Orca.  The native
        # modern endpoint validates the matching method/name headers.
        result={key:value for key,value in headers.items() if key.lower() not in ('mcp-method','mcp-name','x-orca-composite-timeout-s')}
        result['Mcp-Method']='tools/call'; result['Mcp-Name']=name
        result['X-Orca-Composite-Timeout-S']=str(timeout_s)
        return result
    @staticmethod
    def _translated_headers(headers,outer_name,native_name):
        """Validate a caller's modern name before replacing it for upstream."""
        method=next((value for key,value in headers.items() if key.lower()=='mcp-method'),None)
        named=next((value for key,value in headers.items() if key.lower()=='mcp-name'),None)
        if method is not None and method!='tools/call': raise WorkspaceError('Mcp-Method does not match tools/call')
        if named is not None and named!=outer_name: raise WorkspaceError('Mcp-Name does not match the requested tool')
        if native_name==outer_name: return headers
        return Router._native_headers(headers,native_name,120)
    def _native_result(self,generation,request,headers,name,arguments,deadline):
        remaining=math.ceil(deadline-self.clock())
        if remaining<1: raise _ExportUnsettled('composite export request deadline reached')
        name,arguments=native_tool_call(self.native_tools,name,arguments)
        params={'name':name,'arguments':arguments}
        outer=request.get('params')
        if isinstance(outer,dict) and isinstance(outer.get('_meta'),dict): params['_meta']=copy.deepcopy(outer['_meta'])
        call={'jsonrpc':'2.0','id':request.get('id'),'method':'tools/call','params':params}
        try:
            status,raw=self.forward(generation,json.dumps(call,separators=(',',':')).encode(),self._native_headers(headers,name,remaining))
            reply=json.loads(raw)
            result=reply.get('result') if isinstance(reply,dict) else None
            content=result.get('content') if isinstance(result,dict) else None
            if status!=200 or not isinstance(result,dict) or result.get('isError') or not isinstance(content,list) or len(content)!=1 or content[0].get('type')!='text':
                raise ValueError('native operation rejected')
            value=json.loads(content[0]['text'])
        except Exception as exc:
            raise _ExportUnsettled('Orca did not confirm the export operation') from exc
        if not isinstance(value,dict): raise _ExportUnsettled('Orca returned an invalid export result')
        return value
    def _native_call(self, generation, request, headers, name, arguments, answers=None, blocked_ok=False):
        """One slicer call made on the agent's behalf; returns its JSON result or raises with the slicer's own words.
        `answers` is {dialog title: button} for dialogs the caller expects; each one raised is answered and appended to
        answers['given'], and the call's own result is returned once it finishes."""
        native=name
        name,arguments=native_tool_call(self.native_tools,name,arguments)
        params={'name':name,'arguments':arguments}
        # The slicer checks the protocol version in the call against the one in the headers, so the caller's own goes along.
        outer=request.get('params')
        if isinstance(outer,dict) and isinstance(outer.get('_meta'),dict): params['_meta']=copy.deepcopy(outer['_meta'])
        call={'jsonrpc':'2.0','id':request.get('id'),'method':'tools/call','params':params}
        status,raw=self.forward(generation,json.dumps(call,separators=(',',':')).encode(),self._native_headers(headers,name,120))
        try: reply=json.loads(raw)
        except ValueError as exc: raise WorkspaceError(f'the slicer did not answer {name}') from exc
        refused=reply.get('error') if isinstance(reply,dict) else None
        if isinstance(refused,dict): raise _SlicerRefused(f'the slicer refused {name}: {refused.get("message") or "no reason given"}')
        try: result=reply['result']; text=result['content'][0]['text']
        except (KeyError,IndexError,TypeError) as exc: raise WorkspaceError(f'the slicer did not answer {name}') from exc
        if status!=200 or result.get('isError'): raise _SlicerRefused(f'the slicer refused {name}: {text}')
        try: value=json.loads(text)
        except ValueError as exc: raise WorkspaceError(f'the slicer did not answer {name}') from exc
        # A wait made while answering dialogs hands a further dialog back to the loop that answers them.
        if blocked_ok: return value if isinstance(value,dict) else {}
        job=None
        for _ in range(DIALOG_ROUNDS):
            status=value.get('status') if isinstance(value,dict) else None
            # A job waiting behind a further dialog is reported by the wait as still running, not as blocked.
            if status!='blocked_by_dialog' and not (status=='running' and job is not None): break
            dialogs=[d for d in value.get('dialogs') or [] if isinstance(d,dict)]
            if isinstance(value.get('job'),str): job=value['job']
            if answers and job and not dialogs:
                # A wait that stopped on a further dialog does not list it; the app's state does.
                dialogs=[d for d in self._native_call(generation,request,headers,'app_state',{}).get('dialogs') or [] if isinstance(d,dict)]
            if status=='running' and not dialogs:
                value=self._native_call(generation,request,headers,'app_wait',{'for':'job','job':job,'timeout_s':DIALOG_WAIT_SECONDS},blocked_ok=True)
                continue
            if not answers or not dialogs or job is None or any(d.get('title') not in answers for d in dialogs):
                raise WorkspaceError(f'the slicer opened a dialog during {native}; answer it with dialog_answer')
            for dialog in dialogs:
                # An answer is one button, or the buttons to try in order: the first the dialog offers is pressed.
                wanted=answers[dialog['title']]
                offered=[str(b.get('label')).lower() for b in dialog.get('buttons') or [] if isinstance(b,dict)]
                button=wanted if isinstance(wanted,str) else next((choice for choice in wanted if choice.lower() in offered),None)
                if button is None: raise WorkspaceError(f'the slicer opened a dialog during {native} with none of the expected buttons; answer it with dialog_answer')
                self._native_call(generation,request,headers,'dialog_answer',{'button':button,'dialog':{'title':dialog['title']}})
                answers.setdefault('given',[]).append({'dialog':dialog['title'],'message':dialog.get('message'),'answer':button})
            value=self._native_call(generation,request,headers,'app_wait',{'for':'job','job':job,'timeout_s':DIALOG_WAIT_SECONDS},blocked_ok=True)
        if job is not None and isinstance(value,dict) and value.get('status') in ('running','blocked_by_dialog'):
            raise WorkspaceError(f'the slicer did not finish {native} after its dialog was answered; read app_state')
        return value if isinstance(value,dict) else {}
    def _open(self, request, headers, studio, args):
        wanted=args.get('setup')
        if wanted is None: return dict(self.workspace.open_studio(studio,args.get('printer_model'),args.get('nozzle')),**self._kept(studio))
        if args.get('printer_model') is not None or args.get('nozzle') is not None: raise WorkspaceError('pass setup, or printer_model and nozzle, not both')
        if not self.applying.acquire(blocking=False): raise WorkspaceError('a setup is being applied in the slicer now; wait for that slice_open to answer')
        try: return self._open_with_setup(request,headers,studio,wanted)
        finally: self.applying.release()
    def _kept(self, studio):
        """What a workspace opened before was set up for: its setup and which filament number is which source."""
        # A backend that keeps no files beside the slicer workspace has no setup to report.
        try: stored=self.workspace.stored_setup(studio)
        except AttributeError: stored=None
        if stored is None: return {}
        try: planned=setup_plan.plan(stored,self.filaments,self.workspace.stored_numbers(studio))
        except setup_plan.SetupError: return {'setup':stored}
        return {'setup':stored,'filaments':setup_plan.summary(planned)['filaments']}
    def _open_with_setup(self, request, headers, studio, wanted):
        slot=self.workspace.slot(studio)
        stored=self.workspace.stored_setup(studio)
        pending=self.workspace.setup_pending(studio)
        running=self.workspace.is_open(studio)
        if stored is not None or not self.workspace.is_fresh(studio) or (running and pending is None):
            # A workspace that has been worked on keeps what it was set up for: re-applying would drop its filament choices,
            # and one opened by hand may be on another machine.
            result={'workspace':studio} if running else self.workspace.open_studio(studio)
            return dict(result,**{**self._kept(studio),'setup':stored},setup_applied=False,
                        note='This workspace was opened before and keeps its own setup and filaments.' if stored is not None
                        else 'This workspace was opened before without a setup; its printer and filaments are as it was left. Give it a setup with slice_set_setup.')
        if self.print_app is None: raise WorkspaceError('Slice is not connected to the Print app, so it cannot read a setup; open with printer_model and nozzle instead')
        try: setup=self.print_app.setup(wanted)
        except PrintRefused as exc: raise WorkspaceError(str(exc)) from exc
        except PrintUnavailable as exc: raise WorkspaceError(f'{exc}. Nothing was opened; try again, or open with printer_model and nozzle.') from exc
        try: planned=setup_plan.plan(setup,self.filaments)
        except setup_plan.SetupError as exc: raise WorkspaceError(str(exc)) from exc
        model=next(key for key,name in ORCA_MODELS.items() if name==planned['machine'][0])
        if pending is not None and pending!=list(planned['machine']):
            raise WorkspaceError(f'this workspace was started for {pending[0]} with a {pending[1]} mm nozzle and that setup did not finish; call slice_open with that setup again, or use a new workspace for another printer')
        # A setup that stopped part way is finished on the slicer as it stands: still running, or from its checkpoint.
        if running: result={'workspace':studio}
        elif self.workspace.has_checkpoint(studio): result=self.workspace.open_studio(studio)
        else: result=self.workspace.open_studio(studio,model,planned['base_nozzle'])
        self.workspace.mark_setup_pending(studio,planned['machine'])
        generation=self.workspace.authorize(slot)
        try:
            read=self._native_call(generation,request,headers,'settings_get',{'keys':['nozzle_type']})
            item=next((i for i in read.get('items') or [] if isinstance(i,dict) and i.get('key')=='nozzle_type'),None)
            have=max(1,len(self._project_filaments(generation,request,headers)))
            for name,arguments in setup_plan.steps(planned,item,have): self._native_call(generation,request,headers,name,arguments)
        except WorkspaceError as exc:
            raise WorkspaceError(f'{exc}. The setup is not finished: once that is sorted out, call slice_open with the same setup again.') from exc
        finally: self.workspace.finish(generation)
        self.workspace.store_setup(studio,setup)
        return dict(result,setup=setup,setup_applied=True,**setup_plan.summary(planned))
    def _export_print_plates(self, request, headers, studio_workspace, plates, timeout_s, name=None):
        if timeout_s is None: timeout_s=NATIVE_WAIT_MAX_SECONDS
        # Keep below the private gateway's 120-second HTTP deadline; a timeout
        # must remain an explicit uncertain outcome rather than a lost reply.
        if not isinstance(timeout_s,int) or isinstance(timeout_s,bool) or not 1<=timeout_s<=NATIVE_WAIT_MAX_SECONDS:
            raise WorkspaceError(f'timeout_s must be an integer from 1 to {NATIVE_WAIT_MAX_SECONDS}')
        deadline=self.clock()+COMPOSITE_DEADLINE_SECONDS
        def export(generation,plate,path):
            result=self._native_result(generation,request,headers,'export',{'path':path,'format':'sliced_3mf','plates':plate,'overwrite':False},deadline)
            if result.get('path') != path:
                raise _ExportUnsettled('Orca did not confirm the requested export path')
            remaining=math.ceil(deadline-self.clock())
            if remaining<1: raise _ExportUnsettled('composite export request deadline reached')
            idle=self._native_result(generation,request,headers,'wait',{'for':'idle','timeout_s':min(timeout_s,remaining)},deadline)
            if idle.get('satisfied') is not True:
                raise _ExportUnsettled('Orca did not settle before the export timeout')
        return self.workspace.export_print_plates(studio_workspace,plates,export,remaining=lambda: deadline-self.clock(),name=name)
    def _ready_plates(self, request, headers, studio, plates, name=None):
        if not isinstance(plates,list) or any(not isinstance(plate,int) or isinstance(plate,bool) or plate<1 for plate in plates):
            raise WorkspaceError('plates is a list of plate numbers, from 1')
        started=self.clock()
        exported=self._export_print_plates(request,headers,studio,[plate-1 for plate in plates],None,name)
        setup=self.workspace.stored_setup(studio)
        printer=setup.get('printer') if isinstance(setup,dict) else None
        unchecked=None if self.print_app is not None and isinstance(printer,str) else (
            'Slice is not connected to the Print app.' if self.print_app is None else 'This workspace was opened without a setup, so Slice does not know which printer it is for.')
        planned=[]; current=None
        if unchecked is None:
            try: planned=setup_plan.plan(setup,self.filaments,self.workspace.stored_numbers(studio))['filaments']
            except setup_plan.SetupError: planned=[]
        ready=[]
        for saved in exported['plates']:
            number=saved['source_plate_index']+1
            entry={'plate':number,'path':saved['path'],'sha256':saved['sha256'],'size_bytes':saved['size_bytes']}
            if saved.get('existing'): entry['existing']=True
            # The whole request must answer inside the gateway's deadline; a check that cannot fit is left for later.
            if unchecked is None and self.clock()-started>COMPOSITE_DEADLINE_SECONDS-PRINT_CHECK_SECONDS: unchecked='There was no time left to ask the Print app.'
            if unchecked is None:
                try:
                    check=self.print_app.call('plate_check',{'printer':printer,'studio_workspace':studio,'studio_path':saved['path'],'plate':number})
                    sliced_for=check.get('sliced_for'); differs=list(check.get('differs_from_now') or [])
                    if planned and isinstance(sliced_for,dict) and isinstance(sliced_for.get('filaments'),list):
                        # Print reads the file; Slice knows which source and reel each filament number was planned on.
                        named=setup_plan.name_filaments(sliced_for['filaments'],planned)
                        sliced_for=dict(sliced_for,filaments=named)
                        # One more call to Print, made once and only while it still fits in the request's deadline.
                        if current is None and self.clock()-started<=COMPOSITE_DEADLINE_SECONDS-PRINT_CHECK_SECONDS:
                            try: current=self.print_app.call('printer_setup',{'printer':printer}).get('setup') or {}
                            except (PrintRefused,PrintUnavailable): current={}
                        if isinstance((current or {}).get('sources'),list): differs+=setup_plan.reel_differences(named,planned,current)
                        else: entry['note']='The reels loaded on the printer now could not be read, so differs_from_now does not cover them; compare with the Print app\'s printer_setup.'
                    entry.update(validated=True,accepted=check.get('accepted') is True,reasons=check.get('reasons') or [],
                                 sliced_for=sliced_for,differs_from_now=differs)
                except PrintRefused as exc: entry.update(validated=False,note=f'The Print app could not check this plate: {exc}')
                except PrintUnavailable as exc: unchecked=f'{exc}.'
            if 'validated' not in entry: entry.update(validated=False,note=unchecked+' The plate is saved; check it with the Print app\'s plate_check.')
            ready.append(entry)
        failures=[{'plate':failure['source_plate_index']+1,'error':failure['error']} for failure in exported['failures']]
        return {'workspace':studio,'printer':printer,'plates':ready,'failures':failures}
    def _set_setup(self, request, headers, studio, wanted):
        if not self.applying.acquire(blocking=False): raise WorkspaceError('a setup is being applied in the slicer now; wait for that call to answer')
        try:
            stored=self.workspace.stored_setup(studio)
            if not self.workspace.is_open(studio): raise WorkspaceError('that workspace is not open in the slicer; call slice_open first')
            if self.print_app is None: raise WorkspaceError('Slice is not connected to the Print app, so it cannot read a setup')
            try: setup=self.print_app.setup(wanted)
            except PrintRefused as exc: raise WorkspaceError(str(exc)) from exc
            except PrintUnavailable as exc: raise WorkspaceError(f'{exc}. Nothing was changed; try again.') from exc
            try:
                # A workspace opened before setups existed has none: the project in the slicer is all there is to go by.
                before=setup_plan.plan(stored,self.filaments,self.workspace.stored_numbers(studio)) if stored is not None else {'filaments':[]}
                planned=setup_plan.plan(setup,self.filaments)
            except setup_plan.SetupError as exc: raise WorkspaceError(str(exc)) from exc
            generation=self.workspace.authorize(self.workspace.slot(studio))
            moved=None
            try:
                # The project may have been replaced since (project_open), so the machine it is on now is read, not assumed.
                model,size,item=self._project_machine(generation,request,headers)
                # A move to another printer that stopped part way left a record of what the objects printed with.
                record=self.workspace.stored_move(studio)
                moving=(model,size)!=tuple(planned['machine'])
                # Another printer preset: another machine, or another size on the first extruder. A change of the second
                # extruder's size alone is a setting on the same preset, which keeps the project's filaments.
                switching=(model,setup_plan.base_size(size))!=(planned['machine'][0],planned['base_nozzle'])
                # A record is only good while the project is on the machine that move switched it to, where its objects have
                # lost their filaments. On any other machine (the one it started from, or another project opened since)
                # the project itself is read afresh.
                if record is not None and [model,setup_plan.base_size(size)]!=record.get('to'):
                    self.workspace.clear_move(studio); record=None
                if record is not None:
                    # The same machine is not yet the same project: one opened since has other objects, and the record is not its.
                    names=sorted((o.get('index'),o.get('name')) for o in self._all_objects(generation,request,headers,'slice_set_setup') if isinstance(o.get('index'),int))
                    if names!=sorted((o.get('object'),o.get('name')) for o in (record.get('usage') or {}).get('all') or []):
                        self.workspace.clear_move(studio); record=None
                if not switching and record is None and stored is not None:
                    # The same printer preset (a change of the right nozzle's size alone included): a source that is
                    # still loaded keeps its filament number.
                    try: planned=setup_plan.plan(setup,self.filaments,{f['source']:f['filament'] for f in before['filaments']})
                    except setup_plan.SetupError as exc: raise WorkspaceError(str(exc)) from exc
                if (switching or stored is None) and record is None:
                    # Another printer or nozzle size: the slicer drops the project's filaments when its printer changes, so what
                    # every object prints with is written down first and put back on the new setup's filaments after. A project
                    # that never had a setup is treated the same way: its own filaments are matched to the setup's by what they are.
                    rows=self._project_filaments(generation,request,headers)
                    record={'from':[model,size],'to':[planned['machine'][0],planned['base_nozzle']],'old':setup_plan.identities(rows,before['filaments']),'usage':self._filament_usage(generation,request,headers)}
                    self.workspace.store_move(studio,record)
                if switching:
                    try:
                        switched=self._native_call(generation,request,headers,'preset_select',{'type':'printer','name':planned['printer_preset']},
                                                   answers={'Transfer or discard changes':['Transfer','Discard']})
                        # A switch still running is waited for: filaments loaded before it ends would be dropped by it.
                        if switched.get('status')=='running' and isinstance(switched.get('job'),str):
                            self._native_call(generation,request,headers,'app_wait',{'for':'job','job':switched['job'],'timeout_s':30},blocked_ok=True)
                    except _SlicerRefused:
                        # A switch the slicer refused outright did nothing: there is nothing to carry over. Any other stop
                        # (a dialog left open, a wait that ran out) may still end in a switch, so the record stays.
                        self.workspace.clear_move(studio)
                        raise
                    model_now,size_now,item=self._project_machine(generation,request,headers)
                    if (model_now,setup_plan.base_size(size_now))!=(planned['machine'][0],planned['base_nozzle']):
                        raise WorkspaceError(f'the slicer has not finished switching to {planned["printer_preset"]} (it is on {model_now or "an unknown printer"}); read app_state')
                project=self._project_filaments(generation,request,headers)
                planned['write_sizes']=moving
                for name,arguments in setup_plan.steps(planned,item,max(1,len(project))): self._native_call(generation,request,headers,name,arguments)
                if moving:
                    model_now,size_now,_=self._project_machine(generation,request,headers)
                    if (model_now,size_now)!=tuple(planned['machine']):
                        raise WorkspaceError(f'the slicer did not take the planned nozzle sizes ({planned["machine"][1]} mm; it has {size_now or "unknown"} mm); read settings_get nozzle_diameter')
                if record is not None: moved=self._carry_over(generation,request,headers,record,planned)
            except WorkspaceError as exc:
                raise WorkspaceError(f'{exc}. The change is not finished: once that is sorted out, call slice_set_setup with the same setup again.') from exc
            finally: self.workspace.finish(generation)
            self.workspace.store_setup(studio,setup,{f['source']:f['filament'] for f in planned['filaments']})
            if moved is not None: return dict({'workspace':studio,'setup':setup},**moved,**setup_plan.summary(planned))
            now={f['filament']:f for f in planned['filaments']}
            # A filament number changed when it now holds another product, colour, reel, source or nozzle than before,
            # or when the project itself had something else on that number.
            identity=lambda f: tuple(f.get(key) for key in ('preset','colour','reel_id','source','extruder'))
            was={f['filament']:identity(f) for f in before['filaments']}
            held={row['filament']:row['preset'] for row in project}
            changed=sorted(number for number,f in now.items() if number in held and (was.get(number)!=identity(f) or held[number]!=f['preset']))
            unused=[row['filament'] for row in project if row['filament'] not in now]
            return dict({'workspace':studio,'setup':setup,'changed_filaments':changed,'unused_filaments':unused},**setup_plan.summary(planned))
        finally: self.applying.release()
    def _project_machine(self, generation, request, headers):
        """The machine the project in the slicer is on: (printer model, nozzle sizes, the nozzle_type setting as read)."""
        read=self._native_call(generation,request,headers,'settings_get',{'type':'printer','keys':['nozzle_type','printer_model','nozzle_diameter']})
        items={i.get('key'):i for i in read.get('items') or [] if isinstance(i,dict)}
        model=str((items.get('printer_model') or {}).get('value') or '')
        value=(items.get('nozzle_diameter') or {}).get('value')
        # Every nozzle counts, in extruder order: one size when all have it, else each one's, like 0.6/0.4.
        sizes=[str(part).strip() for part in (value if isinstance(value,list) else str(value or '').split(','))]
        return model,setup_plan.machine_size(sizes),items.get('nozzle_type')
    def _all_objects(self, generation, request, headers, what):
        """Every object of the project with its detail, read page by page."""
        rows=[]; offset=0
        for _ in range(OBJECT_PAGES):
            listed=self._native_call(generation,request,headers,'object_list',{'limit':500,'detail':True,**({'offset':offset} if offset else {})})
            rows+=[o for group in (listed.get('plates') or [])+[{'objects':listed.get('outside') or []}] if isinstance(group,dict) for o in group.get('objects') or [] if isinstance(o,dict)]
            offset=listed.get('next_offset')
            if not isinstance(offset,int) or isinstance(offset,bool) or offset<1: return rows
        raise WorkspaceError(f'{what}: the project has too many objects to check ({len(rows)} read so far), so nothing was changed')
    def _filament_usage(self, generation, request, headers):
        """Which filament number prints what in the project now: each object, each part with a filament of its own, and
        the project's supports. `notes` names what cannot be carried to other filament numbers."""
        number=lambda value: isinstance(value,int) and not isinstance(value,bool) and value>=1
        objects=[]; notes=[]; everything=[]
        for o in self._all_objects(generation,request,headers,'slice_set_setup'):
            if not isinstance(o.get('index'),int): continue
            # Every object by index and name: how a later call tells this project from another one.
            everything.append({'object':o['index'],'name':o.get('name')})
            # The list does not say whether a part's filament is its own or its object's, so in an object of several parts
            # each part's is kept: a part set to the same number as its object must follow that filament too.
            parts=[{'part':p.get('index',position),'filament':p['filament']} for position,p in enumerate(o.get('parts') or [])
                   if isinstance(p,dict) and p.get('type') in (None,'part','model_part') and number(p.get('filament'))]
            if len(parts)<2 and all(p['filament']==o.get('filament') for p in parts): parts=[]
            if number(o.get('filament')): objects.append({'object':o['index'],'name':o.get('name'),'filament':o['filament'],'parts':parts})
            if any(isinstance(p,dict) and isinstance(p.get('painted'),dict) and p['painted'].get('mmu') for p in o.get('parts') or []):
                notes.append(f'Object {o["index"]} has painted colours; paint keeps its filament numbers, so check them.')
            own=sorted(key for key in o.get('overrides') or [] if key in ('support_filament','support_interface_filament'))
            if own: notes.append(f'Object {o["index"]} has its own {" and ".join(own)}; it keeps its filament number, so check it.')
        read=self._native_call(generation,request,headers,'settings_get',{'type':'process','keys':['support_filament','support_interface_filament'],'include_meta':False})
        supports={}
        for item in read.get('items') or []:
            try: value=int(str(item.get('value')))
            except (ValueError,TypeError,AttributeError): continue
            if value>=1: supports[item.get('key')]=value
        return {'objects':objects,'all':everything,'supports':supports,'notes':notes}
    def _carry_over(self, generation, request, headers, record, planned):
        """After a move to another printer: put every object, part and support back on the filament of the new setup that
        matches what it printed with. Returns what the agent is told."""
        old={int(number):was for number,was in (record.get('old') or {}).items()}
        usage=record.get('usage') or {}
        mapping=setup_plan.carry(old,planned['filaments'])
        used={}; calls=[]
        def use(was, label, arguments):
            if label: used.setdefault(was,[]).append(label)
            if mapping.get(was) is not None: calls.append(arguments(mapping[was]))
        for o in usage.get('objects') or []:
            use(o['filament'],f'object {o["object"]}',lambda now,o=o: {'target':'object','object':o['object'],'values':{'extruder':now}})
            for p in o.get('parts') or []:
                use(p['filament'],f'object {o["object"]} part {p["part"]}' if p['filament']!=o['filament'] else None,lambda now,o=o,p=p: {'target':'part','object':o['object'],'part':p['part'],'values':{'extruder':now}})
        for key,was in sorted((usage.get('supports') or {}).items()):
            use(was,'supports' if key=='support_filament' else 'support interface',lambda now,key=key: {'type':'process','values':{key:now}})
        # Putting a support material back on the interface makes the slicer offer its own settings for it: the project's are kept.
        for arguments in calls: self._native_call(generation,request,headers,'settings_set',arguments,answers={'Suggestion':'no'})
        view=lambda was: {key:old.get(was,{}).get(key) for key in ('material','product','colour')}
        by={f['filament']:f for f in planned['filaments']}
        reassigned=[{'was':was,'now':mapping[was],'source':by[mapping[was]]['source'],**view(was),'used_by':labels} for was,labels in sorted(used.items()) if mapping.get(was) is not None]
        unmatched=[{'was':was,**view(was),'used_by':labels} for was,labels in sorted(used.items()) if mapping.get(was) is None]
        outside=[]; offset=0
        for _ in range(OBJECT_PAGES):
            listed=self._native_call(generation,request,headers,'object_list',{'limit':500,**({'offset':offset} if offset else {})})
            outside+=[o.get('index') for o in listed.get('outside') or [] if isinstance(o,dict)]
            offset=listed.get('next_offset')
            if not isinstance(offset,int) or isinstance(offset,bool) or offset<1: break
        state=self._native_call(generation,request,headers,'app_state',{})
        process=(state.get('presets') or {}).get('process') if isinstance(state.get('presets'),dict) else None
        notes=list(usage.get('notes') or [])
        if unmatched: notes.append('Nothing in the new setup matches the unmatched filaments; what used them is left on the slicer\'s own choice. Assign them with slice_assign.')
        if outside: notes.append('Some objects are off the new printer\'s bed (outside_bed); arrange or scale them (object_arrange, object_scale_to_fit).')
        origin=record.get('from') or [None,None]
        return {'moved':{'from':{'machine':origin[0],'nozzle_mm':origin[1]},'to':{'machine':planned['machine'][0],'nozzle_mm':planned['machine'][1]}},
                'process_preset':process,'reassigned':reassigned,'unmatched':unmatched,**({'outside_bed':outside} if outside else {}),**({'move_notes':notes} if notes else {})}
    def _project_filaments(self, generation, request, headers):
        """The project's own filaments as the slicer lists them now: {filament, preset, material}, mixed ones left out."""
        listed=self._native_call(generation,request,headers,'filament_list',{})
        rows=[row for row in listed.get('filaments') or [] if isinstance(row,dict) and not row.get('mixed')]
        return [{'filament':row.get('filament_slot',index+1),'preset':row.get('preset'),'material':row.get('type'),'colour':row.get('colour')} for index,row in enumerate(rows)]
    def _recipe(self, request, headers, studio, name, options):
        if name not in recipes.RECIPES: raise WorkspaceError('recipe is one of: '+', '.join(sorted(recipes.RECIPES))+' (slice_recipes describes them)')
        options={} if options is None else options
        if not isinstance(options,dict) or set(options)-{'interface','on_conflict'}: raise WorkspaceError('options takes interface and on_conflict')
        setup=self.workspace.stored_setup(studio); known=[]
        if isinstance(setup,dict):
            try: known=setup_plan.plan(setup,self.filaments,self.workspace.stored_numbers(studio))['filaments']
            except setup_plan.SetupError: known=[]
        generation=self.workspace.authorize(self.workspace.slot(studio))
        try:
            project={row['filament']:row for row in self._project_filaments(generation,request,headers)}
            keys=recipes.RECIPES[name]['sets']
            read=self._native_call(generation,request,headers,'settings_get',{'type':'process','keys':keys,'include_meta':False})
            current={item['key']:item.get('value') for item in read.get('items') or [] if isinstance(item,dict) and isinstance(item.get('key'),str)}
            differs=self._native_call(generation,request,headers,'settings_get',{'type':'process','compare':':saved','limit':500})
            changed={item['key'] for item in differs.get('items') or [] if isinstance(item,dict) and isinstance(item.get('key'),str)}
            interface=options.get('interface')
            if isinstance(interface,str):
                match=next((f for f in known if f['source']==interface),None)
                if match is None or (project.get(match['filament']) or {}).get('preset')!=match['preset']:
                    raise WorkspaceError(f'options.interface: no filament of this project is loaded from {interface}; pass the filament number')
                interface=match['filament']
            elif interface is None:
                try: interface=int(str(current.get('support_interface_filament') or 0))
                except ValueError: interface=0
                if interface<1: raise WorkspaceError('say which filament prints the support interface: options.interface is its number or its source, like external.right')
            elif not isinstance(interface,int) or isinstance(interface,bool) or interface<1: raise WorkspaceError('options.interface is a filament number from 1, or a source like external.right')
            # Every object is checked: the settings apply to the whole project.
            rows=self._all_objects(generation,request,headers,name)
            number=lambda value: isinstance(value,int) and not isinstance(value,bool) and value>=1
            # A part with its own filament prints with that one, so it counts as a part material too.
            parts={o['filament'] for o in rows if number(o.get('filament'))}|{p['filament'] for o in rows for p in o.get('parts') or [] if isinstance(p,dict) and p.get('type') in (None,'part','model_part') and number(p.get('filament'))}
            # The recipe sets the project's settings. An object with its own value for one of them would print with that
            # value instead, unchecked, so the recipe is refused until the override is gone.
            own=sorted({(o.get('index'),key) for o in rows for key in o.get('overrides') or [] if key in keys},key=str)
            if own:
                raise WorkspaceError(f'{name}: '+'; '.join(f'object {index} has its own {key}' for index,key in own)+'. The recipe sets these for the whole project and an object\'s own value would win. '
                                     'Remove each with settings_set {target: "object", object, values: {<setting>: null}}, then call the recipe again')
            try:
                values=recipes.support_interface_contact({number:row['material'] for number,row in project.items()},parts,interface,current.get('support_interface_top_layers'))
                # The interface filament is the caller's own choice here, never a setting to keep: the rest of the group was
                # checked against that filament's material.
                # Interface layers set to none would leave the support body itself touching the part, so that is never kept either.
                to_set,conflicts,kept=recipes.resolve(values,current,changed-{'support_interface_filament','support_interface_top_layers'},options.get('on_conflict'))
            except recipes.RecipeError as exc: raise WorkspaceError(f'{name}: {exc}') from exc
            source=next((f['source'] for f in known if f['filament']==interface and (project.get(interface) or {}).get('preset')==f['preset']),None)
            result={'workspace':studio,'recipe':name,'interface':{'filament':interface,'material':project[interface]['material'],**({'source':source} if source else {})}}
            if conflicts and options.get('on_conflict') is None:
                return dict(result,applied=False,conflicts=conflicts,note='Nothing was changed. The project already changed these settings; call again with options.on_conflict overwrite (take the recipe\'s values) or keep_existing (keep the project\'s).')
            answers={'Suggestion':'no'}
            # The slicer offers to set the same group itself when a support material becomes the interface; the recipe sets it.
            if to_set:
                done=self._native_call(generation,request,headers,'settings_set',{'type':'process','values':to_set},answers)
                # A change the slicer is still making is not applied yet: wait for it once, then hand the job back.
                if done.get('status')=='running' and isinstance(done.get('job'),str):
                    done=self._native_call(generation,request,headers,'app_wait',{'for':'job','job':done['job'],'timeout_s':30},answers)
                if done.get('status')=='running':
                    return dict(result,applied=False,job=done.get('job'),note='The slicer is still applying the settings. Wait with app_wait {for: "job", job}, then call the recipe again to check: it sets only what is still missing.')
            return dict(result,applied=True,set=to_set,kept=kept,**({'dialogs_answered':answers['given']} if answers.get('given') else {}))
        finally: self.workspace.finish(generation)
    def _assign(self, request, headers, studio, entries):
        if not isinstance(entries,list) or not entries: raise WorkspaceError('assign is a list of {filament, object or role}')
        setup=self.workspace.stored_setup(studio); known=[]
        if isinstance(setup,dict):
            try: known=setup_plan.plan(setup,self.filaments,self.workspace.stored_numbers(studio))['filaments']
            except setup_plan.SetupError: known=[]
        generation=self.workspace.authorize(self.workspace.slot(studio))
        try:
            # The project may have brought its own filaments (project_open), so the setup's numbering is checked against it.
            project={row['filament']:row for row in self._project_filaments(generation,request,headers)}
            calls=[]; done=[]
            for position,entry in enumerate(entries):
                label=f'assign[{position}]'
                if not isinstance(entry,dict): raise WorkspaceError(f'{label} is {{filament, object or role}}')
                wanted=entry.get('filament'); role=entry.get('role','model')
                if isinstance(wanted,str):
                    match=next((f for f in known if f['source']==wanted),None)
                    if match is None:
                        raise WorkspaceError(f'{label}: no filament is loaded from {wanted} in this workspace\'s setup'+(': '+', '.join(f['source'] for f in known) if known else '; pass the filament number instead'))
                    number=match['filament']; row=project.get(number)
                    if row is None or row['preset']!=match['preset']:
                        raise WorkspaceError(f'{label}: filament {number} of this project is '+(f'{row["preset"]}' if row else 'missing')+f', not what {wanted} holds, so the project has its own filaments; read filament_list and pass the filament number')
                elif isinstance(wanted,int) and not isinstance(wanted,bool) and wanted>=1:
                    number=wanted; row=project.get(number)
                    if row is None: raise WorkspaceError(f'{label}: this project has no filament {number}; it has {len(project)}')
                    match=next((f for f in known if f['filament']==number and f['preset']==row['preset']),None)
                else: raise WorkspaceError(f'{label}.filament is a filament number from 1, or a source like ams1.slot4')
                target={key:entry[key] for key in ('object','object_id','part','part_id') if entry.get(key) is not None}
                has_object='object' in target or 'object_id' in target; has_part='part' in target or 'part_id' in target
                if role not in ('model','support','support_interface'): raise WorkspaceError(f'{label}.role is model, support or support_interface')
                if role=='model':
                    if not has_object: raise WorkspaceError(f'{label} needs the object the filament prints (object or object_id), or a role')
                    if has_part and 'object' not in target and 'part_id' not in target: raise WorkspaceError(f'{label}: a part index needs its object index')
                    arguments=dict(target,target='part' if has_part else 'object',values={'extruder':number})
                else:
                    if has_part: raise WorkspaceError(f'{label}: supports are set for an object or the whole project, not a part')
                    key='support_filament' if role=='support' else 'support_interface_filament'
                    arguments=dict(target,target='object',values={key:number}) if has_object else {'type':'process','values':{key:number}}
                calls.append(arguments)
                done.append({**target,'role':role,'filament':number,
                             **({'source':match['source'],'nozzle':match['nozzle'],'material':match['material']} if match else {'material':row['material']})})
            for position,arguments in enumerate(calls):
                try: self._native_call(generation,request,headers,'settings_set',arguments)
                except WorkspaceError as exc:
                    raise WorkspaceError(f'assign[{position}]: {exc}'+(f'. The {position} before it were applied.' if position else '')) from exc
        finally: self.workspace.finish(generation)
        return {'workspace':studio,'assigned':done}
    def _save_project(self, request, headers, studio, name=None):
        deadline=self.clock()+COMPOSITE_DEADLINE_SECONDS
        def save(generation,path):
            result=self._native_result(generation,request,headers,'save_project',{'path':path,'overwrite':False},deadline)
            if result.get('path') not in (None,path): raise _ExportUnsettled('Orca did not confirm the requested project path')
            idle=self._native_result(generation,request,headers,'wait',{'for':'idle','timeout_s':max(1,min(NATIVE_WAIT_MAX_SECONDS,math.ceil(deadline-self.clock())))},deadline)
            if idle.get('satisfied') is not True: raise _ExportUnsettled('Orca did not settle after saving the project')
        return self.workspace.save_project(studio,save,name=name)
    def _add_models(self, request, headers, studio, paths):
        """Imports workspace files into the open project, so a caller never handles the slicer's own file paths."""
        if not isinstance(paths,list) or not 1<=len(paths)<=32 or any(not isinstance(path,str) for path in paths) or len(set(paths))!=len(paths):
            raise WorkspaceError('paths lists the workspace files to add, like design/bracket/bracket.step')
        files=[self.workspace.take_file(studio,path)['file'] for path in paths]
        generation=self.workspace.authorize(self.workspace.slot(studio))
        try:
            # The slicer asks for a STEP file's mesh quality even on a silent import; its defaults are taken.
            answers={'STEP file import parameters':'OK'}
            added=self._native_call(generation,request,headers,'project_import',{'paths':files,'silent':True},answers=answers)
        finally: self.workspace.finish(generation)
        return {'workspace':studio,'paths':paths,'added':added.get('added'),'objects':added.get('objects'),'names':added.get('names'),'plates':added.get('plates'),'answered':answers.get('given',[])}
    def handle(self, data, headers):
        try: req=json.loads(data)
        except (ValueError,UnicodeDecodeError): return 400,b''
        if not isinstance(req,dict) or req.get('jsonrpc')!='2.0' or not isinstance(req.get('method'),str): return 400,b''
        method=req['method']; params=req.get('params') or {}
        if not isinstance(params,dict): return 400,b''
        modern=isinstance(params.get('_meta'),dict) and 'io.modelcontextprotocol/protocolVersion' in params['_meta']
        if method=='notifications/initialized' and 'id' not in req: return 202,b''
        if method in ('initialize','server/discover','tools/list','ping'):
            if method=='ping': result={}
            else:
                cached=self.cache.get((method,modern))
                if cached is None: return 503,b''
                result=copy.deepcopy(cached)
            if method in ('initialize','server/discover'):
                result['instructions']=(INSTRUCTIONS+'\n'+result.get('instructions','')).strip()
            if method=='tools/list':
                for tool in result['tools']:
                    schema=tool.setdefault('inputSchema',{'type':'object'})
                    if tool.get('name') in {control['name'] for control in CONTROL} or 'workspace' in schema.get('properties',{}): return 503,b''
                    schema.setdefault('properties',{})['workspace']=copy.deepcopy(WORKSPACE)
                    schema['properties']['workspace']['description']='The 3D Studio workspace open in the slicer (slice_open).'
                    required=schema.setdefault('required',[])
                    if 'workspace' not in required: required.append('workspace')
                result['tools']=[tool for tool in result['tools'] if tool.get('name') not in HIDDEN_NATIVE|UNLISTED_NATIVE]+copy.deepcopy(CONTROL)
            return 200,json.dumps(self.result(req,result,modern),separators=(',',':')).encode()
        if method!='tools/call': return 200,json.dumps(self.error(req,'Unsupported method')).encode()
        name=params.get('name'); args=params.get('arguments',{})
        if not isinstance(name,str) or not isinstance(args,dict): return 400,b''
        try:
            studio=args.get('workspace')
            if name=='slice_open': result=self._open(req,headers,studio,args)
            elif name=='slice_status':
                result=self.workspace.status(None if studio is None else self.workspace.slot(studio))
                if studio is not None:
                    result['workspace']=studio; result['setup']=self.workspace.stored_setup(studio)
            elif name=='slice_take_file': result=self.workspace.take_file(studio,args.get('path'))
            elif name=='slice_ready_plates': result=self._ready_plates(req,headers,studio,args.get('plates'),args.get('name'))
            elif name=='slice_set_setup': result=self._set_setup(req,headers,studio,args.get('setup'))
            elif name=='slice_assign': result=self._assign(req,headers,studio,args.get('assign'))
            elif name=='slice_recipes': result={'recipes':recipes.listing()}
            elif name=='slice_recipe': result=self._recipe(req,headers,studio,args.get('recipe'),args.get('options'))
            elif name=='slice_add_models': result=self._add_models(req,headers,studio,args.get('paths'))
            elif name=='slice_save_project': result=self._save_project(req,headers,studio,args.get('name'))
            elif name=='slice_export_plates': raise WorkspaceError('slice_export_plates is now slice_ready_plates, which numbers plates from 1 and has the Print app check each one.')
            elif name=='slice_close': result=self.workspace.close(self.workspace.slot(studio))
            else:
                hidden=name if name in HIDDEN_NATIVE else args.get('tool') if name in ('tool_call','tool_describe') and args.get('tool') in HIDDEN_NATIVE else None
                if hidden: raise WorkspaceError(f'{hidden} prints or talks to a printer, which the slicer does not do. Hand the plates to the Print app with slice_ready_plates.')
                if name=='preset_select' and args.get('type')=='printer': raise WorkspaceError('Switching the printer preset by hand drops the project\'s filaments. Use slice_set_setup {workspace, setup} to move the project to another printer or nozzle size.')
                if self._names_shared_path(args): raise WorkspaceError('Orca works on copies: use slice_take_file for a workspace file, and slice_ready_plates to save plates in the workspace.')
                generation=self.workspace.authorize(self.workspace.slot(studio))
                try:
                    args=dict(args); args.pop('workspace',None)
                    native_name,native_args=native_tool_call(self.native_tools,name,args)
                    req['params']=dict(params,name=native_name,arguments=native_args)
                    native_headers=self._translated_headers(headers,name,native_name)
                    return self.forward(generation,json.dumps(req,separators=(',',':')).encode(),native_headers)
                finally: self.workspace.finish(generation)
            text=json.dumps(result,separators=(',',':'))
            return 200,json.dumps(self.result(req,{'content':[{'type':'text','text':text}]},modern),separators=(',',':')).encode()
        except WorkspaceError as e:
            return 200,json.dumps(self.result(req,{'isError':True,'content':[{'type':'text','text':str(e)}]},modern),separators=(',',':')).encode()
        except Exception:
            # Startup, checkpoint or transport errors may have dispatched work;
            # expose no secrets and never replay the request.
            return 200,json.dumps(self.result(req,{'isError':True,'content':[{'type':'text','text':'Workspace operation failed; check status before retrying.'}]},modern),separators=(',',':')).encode()
