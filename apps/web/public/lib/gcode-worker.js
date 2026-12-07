// Parses a plate's G-code off the page's own thread, so a big plate doesn't freeze the screen.
import { parse, kindCounts } from "./gcode.js";

onmessage = (e) => {
  try {
    const r = parse(new Uint8Array(e.data));
    postMessage({ ok: true, ...r, kinds: kindCounts(r.buffer, r.count) }, [r.buffer]);
  } catch (err) {
    postMessage({ ok: false, message: String(err?.message || err) });
  }
};
