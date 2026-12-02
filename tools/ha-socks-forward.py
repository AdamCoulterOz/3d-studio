import asyncio, os, re, struct
host, port = re.match(r"https?://([^/:]+):?(\d+)?", os.environ["HA_URL"]).groups(); port = int(port or 80)
async def pipe(r, w):
    try:
        while d := await r.read(65536): w.write(d); await w.drain()
    except Exception: pass
    finally: w.close()
async def handle(r, w):
    sr, sw = await asyncio.open_connection("127.0.0.1", 1055)
    sw.write(b"\x05\x01\x00"); await sr.readexactly(2)
    h = host.encode(); sw.write(b"\x05\x01\x00\x03" + bytes([len(h)]) + h + struct.pack(">H", port)); await sr.readexactly(10)
    await asyncio.gather(pipe(r, sw), pipe(sr, w))
async def main():
    s = await asyncio.start_server(handle, "127.0.0.1", 18123); await s.serve_forever()
asyncio.run(main())
