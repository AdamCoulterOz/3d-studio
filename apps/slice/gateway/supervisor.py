"""Single owner of metadata probe, per-job Orca children, and private gateway."""
import http.client
import json
import os
import secrets
import signal
import sys
from pathlib import Path
from gateway import PlatformServer, Server, token_from_file
from orca_backend import OrcaBackend
from protocol import Router
from workspace import Workspace, shutdown_or_exit
from studio_store import StudioStore
from print_client import PrintClient
from setup_plan import FilamentIndex

# ORCA_GATEWAY_PLATFORM_AUTH=1: listen on ORCA_GATEWAY_LISTEN (host:port) for a
# platform that signs callers in; otherwise the private Unix socket and bearer.
platform=os.environ.get('ORCA_GATEWAY_PLATFORM_AUTH')=='1'
host=os.environ.get('ORCA_GATEWAY_HOST','')
if (host or not platform) and (not host or any(c in host for c in '\r\n/ ')): raise SystemExit('invalid gateway Host')
if platform:
    listen_host,_,listen_port=os.environ.get('ORCA_GATEWAY_LISTEN','0.0.0.0:3000').rpartition(':')
    if not listen_host or not listen_port.isdigit(): raise SystemExit('invalid ORCA_GATEWAY_LISTEN')
    gateway_path=os.environ.get('ORCA_GATEWAY_PATH','/mcp')
    if not gateway_path.startswith('/') or any(c in gateway_path for c in '\r\n ?#'): raise SystemExit('invalid ORCA_GATEWAY_PATH')
    users=[u for u in os.environ.get('ORCA_GATEWAY_PLATFORM_USERS','').split(',') if u.strip()]
else:
    token=token_from_file(os.environ['ORCA_GATEWAY_TOKEN_FILE'])
os.umask(0o077)
# A platform that keeps state in one data folder can move both roots there.
root=Path(os.environ.get('ORCA_STATE_ROOT','/home/orca'))/'.config'/'orca-shared'; root.mkdir(parents=True,exist_ok=True,mode=0o700)
artifacts=os.environ.get('ORCA_ARTIFACT_ROOT','/artifacts')
if not os.path.isabs(artifacts): raise SystemExit('invalid ORCA_ARTIFACT_ROOT')
backend=OrcaBackend(root,os.environ.get('ORCA_PROFILE_TEMPLATE'),artifacts)
# The shared 3D Studio workspaces (lab-app's `workspaces` share). Slice writes only their slice/ folders.
studio_root=os.environ.get('ORCA_STUDIO_ROOT')
if not studio_root or not os.path.isabs(studio_root): raise SystemExit('set ORCA_STUDIO_ROOT to the 3D Studio workspaces folder')
studio=StudioStore(studio_root,'slice')
workspace=Workspace(backend,int(os.environ.get('ORCA_IDLE_SECONDS','900')),int(os.environ.get('ORCA_HARD_SECONDS','14400')),studio=studio)

def native(body, token, headers=None, timeout_s=120):
    if not isinstance(timeout_s,int) or isinstance(timeout_s,bool) or not 1<=timeout_s<=120: raise ValueError('invalid native timeout')
    conn=http.client.HTTPConnection('127.0.0.1',13619,timeout=timeout_s)
    h={'Host':'127.0.0.1:13619','Authorization':'Bearer '+token,'Content-Type':'application/json'}
    for key,value in (headers or {}).items():
        if key.lower() in ('mcp-protocol-version','mcp-method','mcp-name'): h[key]=value
    try:
        conn.request('POST','/mcp',body=body,headers=h)
        response=conn.getresponse(); result=response.read(32*1024*1024+1)
        if len(result)>32*1024*1024: raise ValueError('upstream reply too large')
        return response.status,result
    finally: conn.close()

def forward(generation, body, headers):
    # Capturing a generation-specific token prevents a stale request from
    # authenticating against a later process on the same loopback port.
    with workspace.lock:
        c=backend.current
        # The composite export control owns the workspace while it performs
        # its export-and-settle sequence.  Public native calls cannot enter
        # this state (they require authorize(), which only accepts active).
        if workspace.state not in ('active','exporting') or workspace.generation!=generation or not c or c['generation']!=generation:
            return 503,b''
        child_token=c['token']
        timeout_s=120
        if workspace.state=='exporting':
            value=headers.get('X-Orca-Composite-Timeout-S')
            if not isinstance(value,str) or not value.isascii() or not value.isdigit() or not 1<=int(value)<=105:
                return 503,b''
            timeout_s=int(value)
    return native(body,child_token,headers,timeout_s)

def probe():
    probe_token=secrets.token_hex(32)
    try:
        backend.start(0,probe_token)
        cache={}
        for method,modern in [('initialize',False),('tools/list',False),('server/discover',True),('tools/list',True)]:
            params={}
            if method=='initialize': params={'protocolVersion':'2025-11-25','capabilities':{},'clientInfo':{'name':'orca-metadata-probe','version':'1'}}
            headers={}
            if modern:
                params['_meta']={'io.modelcontextprotocol/protocolVersion':'2026-07-28'}
                headers={'MCP-Protocol-Version':'2026-07-28','Mcp-Method':method}
            body=json.dumps({'jsonrpc':'2.0','id':1,'method':method,'params':params}).encode()
            status,raw=native(body,probe_token,headers)
            parsed=json.loads(raw)
            if status!=200 or 'result' not in parsed: raise RuntimeError('native metadata probe failed')
            cache[(method,modern)]=parsed['result']
        return cache
    finally:
        if not backend.stop(0): raise RuntimeError('probe child did not exit')

server=None
try:
    if platform: server=PlatformServer((listen_host,int(listen_port)),users,host or None,gateway_path)
    else: server=Server('/run/orca-gateway/mcp.sock',token,host)
    cache=probe()
    backend.set_native_tools(cache[('tools/list',False)])
    # The Print app, called app to app for the setup to slice for. lab-app sets LABAPP_TOKEN when app.yaml lists `calls: [print]`.
    print_app=None
    print_url=os.environ.get('SLICE_PRINT_URL'); labapp_token=os.environ.get('LABAPP_TOKEN')
    if print_url and labapp_token: print_app=PrintClient(print_url,labapp_token)
    filaments=FilamentIndex.load(os.environ.get('ORCA_FILAMENT_PROFILES','/opt/orca/resources/profiles/BBL/filament'))
    server.router=Router(workspace,cache,forward,studio_root=studio_root,print_app=print_app,filaments=filaments)
    server.timeout=1
    running=True
    def stop(*_):
        global running
        running=False
    signal.signal(signal.SIGTERM,stop); signal.signal(signal.SIGINT,stop)
    while running:
        server.handle_request()
        workspace.expire_if_due()
        if workspace.state=='stopping':
            if backend.current and ('identity' not in backend.current or backend.current.get('unsettled')):
                raise RuntimeError('unidentified detached child; fail-stop required')
            workspace.retry_stop()
finally:
    shutdown_or_exit(workspace,server)
