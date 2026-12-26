# cardclock.py <folder>: what the clock of the graphics card (WebGPU timestamp-query) counts from, in each start
import datetime, glob, json, os, sys
for p in sorted(glob.glob(sys.argv[1] + "/*-[12].json")):
    name = os.path.basename(p)[:-5]
    try: d = json.load(open(p, encoding="utf-8"))
    except Exception as e: print("  ", name, "no result", type(e).__name__); continue
    d = d.get("light") or d.get("boot") or d; v, w = (d.get("raw") or {}).get("webgpu.timestamp", (0, 0))
    if not v: print("  ", name, "no clock:", str((d.get("errors") or {}).get("webgpu"))[:80]); continue
    print("  ", name, f"{int(v)} ns, counts from", datetime.datetime.fromtimestamp((w - v / 1e6) / 1000, datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3])
