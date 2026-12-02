# Usage: ha-dashboard.py get|save <file> <dashboard-url-path>, e.g. 3d-printers or filament-drying.
# Needs tools/ha-socks-forward.py running and HA_TOKEN set.
import asyncio, json, os, sys, aiohttp
async def main():
    cmd = sys.argv[1]
    async with aiohttp.ClientSession(trust_env=False) as s, s.ws_connect("http://127.0.0.1:18123/api/websocket", max_msg_size=0) as ws:
        await ws.receive_json(); await ws.send_json({"type": "auth", "access_token": os.environ["HA_TOKEN"]}); print((await ws.receive_json())["type"], file=sys.stderr)
        msg = {"id": 1, "type": "lovelace/config" + ("/save" if cmd == "save" else ""), "url_path": sys.argv[3]}
        if cmd == "save": msg["config"] = json.load(open(sys.argv[2]))
        await ws.send_json(msg); r = await ws.receive_json()
        if cmd == "get": json.dump(r["result"], open(sys.argv[2], "w"), indent=1)
        print(r["success"], r.get("error"))
asyncio.run(main())
