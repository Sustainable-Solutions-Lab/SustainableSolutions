#!/usr/bin/env python3
"""Build public/tools/world-land.json, the land outlines behind the
contrails tool's route map: Natural Earth 1:50m land, simplified to about
the map's on-screen resolution, small islands dropped, coordinates rounded.

Output: list of outer rings, each a list of [lon, lat].

    curl -sLO https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_50m_land.geojson
    python3 scripts/gen-world-land.py ne_50m_land.geojson
"""
import json
import sys
from pathlib import Path

from shapely.geometry import shape

TOL = 0.06        # degrees; ~1 px at the map's usual zoom
MIN_AREA = 0.25   # square degrees; drops islets that render as specks

src = json.load(open(sys.argv[1]))
rings = []
for feat in src["features"]:
    g = shape(feat["geometry"])
    for poly in getattr(g, "geoms", [g]):
        if poly.area < MIN_AREA:
            continue
        s = poly.simplify(TOL, preserve_topology=True)
        for p in getattr(s, "geoms", [s]):
            pts = [[round(x, 2), round(y, 2)] for x, y in p.exterior.coords]
            if len(pts) >= 4:
                rings.append(pts)
out = Path(__file__).resolve().parent.parent / "public/tools/world-land.json"
out.write_text(json.dumps(rings, separators=(",", ":")))
print(len(rings), "rings,", sum(map(len, rings)), "points,", out.stat().st_size // 1024, "KB")
