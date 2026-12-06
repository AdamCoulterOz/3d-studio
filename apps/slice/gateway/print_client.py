"""Slice's one call into another app: the Print app's tools, over lab-app's app-to-app MCP.

lab-app gives an app that lists `calls: [print]` a LABAPP_TOKEN; Print sees the caller as
the app `slice`, with no person signed in. Only reads are made here (printer_setup,
plate_check); Slice never prints.
"""
import http.client
import json
import urllib.error
import urllib.request

class PrintUnavailable(Exception):
    """Print could not be reached or did not answer as an MCP server."""
class PrintRefused(Exception):
    """Print answered, and said no; the message is Print's own words."""

class PrintClient:
    def __init__(self, url, token, timeout=30, opener=urllib.request.urlopen):
        if not url or not token: raise ValueError('the Print app address and LABAPP_TOKEN are both needed')
        self.url,self.token,self.timeout,self.opener=url,token,timeout,opener
    def _post(self, body, session=None):
        headers={'Authorization':'Bearer '+self.token,'Content-Type':'application/json','Accept':'application/json, text/event-stream'}
        if session: headers['Mcp-Session-Id']=session
        request=urllib.request.Request(self.url,data=json.dumps(body).encode(),headers=headers,method='POST')
        try:
            with self.opener(request,timeout=self.timeout) as response:
                raw=response.read(8*1024*1024+1); kind=response.headers.get('Content-Type','')
                sid=response.headers.get('Mcp-Session-Id')
        except (urllib.error.URLError,http.client.HTTPException,OSError,ValueError) as exc: raise PrintUnavailable(f'the Print app could not be reached: {exc}') from exc
        if len(raw)>8*1024*1024: raise PrintUnavailable('the Print app sent too large a reply')
        if not raw.strip(): return None,sid
        text=raw.decode('utf-8','replace')
        if 'text/event-stream' in kind:
            # The reply is the last data line that carries a result or an error for this request.
            messages=[]
            for line in text.splitlines():
                if line.startswith('data:'):
                    try: messages.append(json.loads(line[5:].strip()))
                    except ValueError: pass
            found=[m for m in messages if isinstance(m,dict) and m.get('id')==body.get('id') and ('result' in m or 'error' in m)]
            if not found: raise PrintUnavailable('the Print app sent no reply to the call')
            return found[-1],sid
        try: return json.loads(text),sid
        except ValueError as exc: raise PrintUnavailable('the Print app sent a reply that is not JSON') from exc
    def call(self, tool, arguments):
        """Calls one Print tool and returns its JSON result."""
        reply,session=self._post({'jsonrpc':'2.0','id':1,'method':'initialize','params':{'protocolVersion':'2025-06-18','capabilities':{},'clientInfo':{'name':'studio-slice','version':'1'}}})
        if not isinstance(reply,dict) or 'result' not in reply: raise PrintUnavailable('the Print app did not accept the connection')
        self._post({'jsonrpc':'2.0','method':'notifications/initialized'},session)
        reply,_=self._post({'jsonrpc':'2.0','id':2,'method':'tools/call','params':{'name':tool,'arguments':arguments}},session)
        if not isinstance(reply,dict): raise PrintUnavailable('the Print app sent no reply to the call')
        if 'error' in reply: raise PrintUnavailable(f'the Print app could not run {tool}: {(reply["error"] or {}).get("message","unknown error")}')
        result=reply.get('result') or {}
        content=result.get('content') or []
        text=next((c.get('text') for c in content if isinstance(c,dict) and c.get('type')=='text'),None)
        if result.get('isError'): raise PrintRefused(str(text or f'{tool} was refused').removeprefix('Error: '))
        if isinstance(result.get('structuredContent'),dict): return result['structuredContent']
        try: value=json.loads(text)
        except (TypeError,ValueError) as exc: raise PrintUnavailable(f'the Print app sent an unreadable {tool} result') from exc
        if not isinstance(value,dict): raise PrintUnavailable(f'the Print app sent an unreadable {tool} result')
        return value
    def setup(self, wanted):
        """The setup to slice for: a printer's current one, or one planned with a change."""
        if isinstance(wanted,str): arguments={'printer':wanted}
        elif isinstance(wanted,dict) and isinstance(wanted.get('printer'),str) and set(wanted)<={'printer','change'}:
            arguments={'printer':wanted['printer'],**({'change':wanted['change']} if wanted.get('change') is not None else {})}
        else: raise PrintRefused('setup is a printer name, or {printer, change} as printer_setup takes them')
        result=self.call('printer_setup',arguments)
        if result.get('possible_setup') is False:
            reasons='; '.join(str(r.get('message')) for r in result.get('reasons') or [] if isinstance(r,dict))
            raise PrintRefused('that setup cannot be made: '+(reasons or 'Print gave no reason'))
        if not isinstance(result.get('setup'),dict): raise PrintUnavailable('the Print app sent no setup')
        return result['setup']
