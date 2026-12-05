"""MCP metadata and exclusive-workspace policy for a single Orca GUI."""
import copy
import json
import math
import time
from workspace import NOZZLES, ORCA_MODELS, WorkspaceError, _ExportUnsettled

# The private native gateway has a 120-second socket deadline.  A composite
# handoff must leave time to turn a bounded native timeout into a response with
# already-published receipts, rather than losing the whole request at the edge.
COMPOSITE_DEADLINE_SECONDS=105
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

INSTRUCTIONS = ('Call workspace_create, or workspace_attach with the common ID from the printer service, then workspace_open. Pass that ID to every Orca tool call. '
                'Wait for jobs and export before workspace_close. To hand selected printable plates to the printer service, prefer workspace_export_print_plates: it exports each requested source plate separately, waits for Orca to settle, verifies the source plate\'s retained archive G-code and matching filament metadata, and returns one receipt per successful plate with artifact_plate_index for printer inspection. '
                'Adopt each receipt through workspace_adopt_export on the printer service. workspace_publish_file remains for an already-exported artifact: first use Orca export to write it to /artifacts/<workspace_id>/<filename>, then call workspace_publish_file with only <filename> as relative_path. '
                'workspace_publish_file cannot read private project files, checkpoints, or an arbitrary server path. Use workspace_open with the same ID after a verified checkpoint; recovery is required after an unclean stop. Unfinished outcomes are unknown.')
CONTROL = [
 {'name':'workspace_create','description':'Create a durable cold workspace and return its ID.', 'inputSchema':{'type':'object','properties':{},'additionalProperties':False}},
 {'name':'workspace_attach','description':'Cold attach an existing common workspace ID, idempotently.', 'inputSchema':{'type':'object','properties':{'workspace_id':{'type':'string'}},'required':['workspace_id'],'additionalProperties':False}},
 {'name':'workspace_open','description':'Open a workspace from its verified checkpoint; unclean workspaces require recovery. On a new workspace, printer_model and nozzle pick the printer preset it starts on: pass the target printer\'s model from the printer service (list_configured_printers). Without them it starts on the X2D 0.4 nozzle; a workspace opened before keeps its own printer.', 'inputSchema':{'type':'object','properties':{'workspace_id':{'type':'string'},'printer_model':{'type':'string','enum':sorted(ORCA_MODELS),'description':'The target printer\'s model, as the printer service names it (x2d, a1, ...).'},'nozzle':{'type':'string','enum':list(NOZZLES),'description':'Nozzle diameter in mm. Default 0.4.'}},'required':['workspace_id'],'additionalProperties':False}},
 {'name':'workspace_status','description':'Read worker state; optionally check a workspace ID.', 'inputSchema':{'type':'object','properties':{'workspace_id':{'type':'string'}},'additionalProperties':False}},
 {'name':'workspace_close','description':'End the owned workspace; unfinished outcomes may be unknown.', 'inputSchema':{'type':'object','properties':{'workspace_id':{'type':'string'}},'required':['workspace_id'],'additionalProperties':False}},
 {'name':'workspace_export_print_plates','description':'Export selected zero-based source plates one at a time as sliced 3MF, wait for Orca to settle after each, verify each archive has only that retained source plate G-code and matching nonempty filament IDs, and publish verified copies to the shared printer outbox. Each success returns artifact_plate_index for the printer inspection tools. The whole composite request has a bounded 105-second deadline and returns finalized receipts plus explicit not-attempted failures when it expires; it never inspects or dispatches a print.', 'inputSchema':{'type':'object','properties':{'workspace_id':{'type':'string'},'plates':{'type':'array','minItems':1,'maxItems':32,'items':{'type':'integer','minimum':0},'uniqueItems':True,'description':'Zero-based source plate indexes to hand off.'},'timeout_s':{'type':'integer','minimum':1,'maximum':NATIVE_WAIT_MAX_SECONDS,'default':NATIVE_WAIT_MAX_SECONDS,'description':'Maximum bounded time to wait for each Orca export to settle, within the composite request deadline.'}},'required':['workspace_id','plates'],'additionalProperties':False}},
 {'name':'workspace_publish_file','description':'Copy a finished export from /artifacts/<workspace_id>/<relative_path> to the shared outbox. Export there first; relative_path cannot name a private project, checkpoint, or arbitrary server file.', 'inputSchema':{'type':'object','properties':{'workspace_id':{'type':'string'},'relative_path':{'type':'string','description':'Path relative to /artifacts/<workspace_id>, created by Orca export.'}},'required':['workspace_id','relative_path'],'additionalProperties':False}},
 {'name':'workspace_export_delete','description':'Delete a published outbox copy after verifying its hash.', 'inputSchema':{'type':'object','properties':{'workspace_id':{'type':'string'},'export_id':{'type':'string'},'sha256':{'type':'string'}},'required':['workspace_id','export_id','sha256'],'additionalProperties':False}},
]
class Router:
    def __init__(self, workspace, cache, forward, clock=time.monotonic):
        self.workspace,self.cache,self.forward,self.clock=workspace,cache,forward,clock
        catalog=cache.get(('tools/list',False),{})
        tools=catalog.get('tools') if isinstance(catalog,dict) else None
        self.native_tools={tool.get('name') for tool in tools if isinstance(tool,dict) and isinstance(tool.get('name'),str)} if isinstance(tools,list) else set()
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
    def _export_print_plates(self, request, headers, workspace_id, plates, timeout_s):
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
        return self.workspace.export_print_plates(workspace_id,plates,export,remaining=lambda: deadline-self.clock())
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
                    if tool.get('name') in {control['name'] for control in CONTROL} or 'workspace_id' in schema.get('properties',{}): return 503,b''
                    schema.setdefault('properties',{})['workspace_id']={'type':'string','description':'Workspace ID from workspace_create or workspace_open.'}
                    required=schema.setdefault('required',[])
                    if 'workspace_id' not in required: required.append('workspace_id')
                result['tools']+=copy.deepcopy(CONTROL)
            return 200,json.dumps(self.result(req,result,modern),separators=(',',':')).encode()
        if method!='tools/call': return 200,json.dumps(self.error(req,'Unsupported method')).encode()
        name=params.get('name'); args=params.get('arguments',{})
        if not isinstance(name,str) or not isinstance(args,dict): return 400,b''
        try:
            if name=='workspace_create': result=self.workspace.create()
            elif name=='workspace_attach': result=self.workspace.attach(args.get('workspace_id'))
            elif name=='workspace_open': result=self.workspace.open(args.get('workspace_id'),args.get('printer_model'),args.get('nozzle'))
            elif name=='workspace_status': result=self.workspace.status(args.get('workspace_id'))
            elif name=='workspace_close': result=self.workspace.close(args.get('workspace_id'))
            elif name=='workspace_export_print_plates': result=self._export_print_plates(req,headers,args.get('workspace_id'),args.get('plates'),args.get('timeout_s'))
            elif name=='workspace_publish_file': result=self.workspace.publish_file(args.get('workspace_id'),args.get('relative_path'))
            elif name=='workspace_export_delete': result=self.workspace.export_delete(args.get('workspace_id'),args.get('export_id'),args.get('sha256'))
            else:
                workspace_id=args.get('workspace_id'); generation=self.workspace.authorize(workspace_id)
                try:
                    args=dict(args); args.pop('workspace_id',None)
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
