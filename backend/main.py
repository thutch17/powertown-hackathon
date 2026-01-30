# fastapi backend: buildings, utility, ahj, towns from postgres

import os
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, Query, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
import psycopg2
from psycopg2.extras import RealDictCursor
import json

# Load .env
try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parent.parent / ".env")
except ImportError:
    pass

app = FastAPI(title="Battery Prospecting API", version="1.0.0")

# CORS for frontend
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # In production, set to your frontend URL
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def get_db():
    # open postgres connection from env
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise HTTPException(status_code=500, detail="DATABASE_URL not set")
    return psycopg2.connect(url)


def compute_ahj_multiplier(permit_count: int) -> float:
    # 1x for few permits, scales up to 2x for lots of permits
    if permit_count <= 10:
        return 1.0
    multiplier = 1.0 + min(1.0, (permit_count - 10) / 1000.0)
    return multiplier


def compute_viability(area_sq_ft: float, permit_count: int = 0) -> float:
    # area times permit multiplier (raw score before normalizing)
    multiplier = compute_ahj_multiplier(permit_count)
    return area_sq_ft * multiplier * 1000


@app.get("/")
def root():
    # health / list of endpoints
    return {"message": "Battery Prospecting API", "endpoints": ["/api/buildings", "/api/utility", "/api/ahj", "/api/towns", "/api/region_viability"]}


@app.get("/api/buildings")
def get_buildings(
    bbox: Optional[str] = Query(None, description="Bounding box: min_lng,min_lat,max_lng,max_lat"),
    min_area: Optional[float] = Query(None, description="Minimum area in sq ft"),
    town_id: Optional[int] = Query(None, description="Filter by TOWN_ID"),
    utility: Optional[str] = Query(None, description="Filter by utility provider (partial match)"),
    min_ahj_score: Optional[int] = Query(None, description="Minimum AHJ score (1-5)"),
    use_class: Optional[str] = Query(None, description="Filter by parcel use_class: commercial|industrial"),
    limit: int = Query(10000, description="Max features to return"),
):
    # buildings as geojson, filter by bbox/area/town/utility/ahj
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            # Build WHERE clause with psycopg2 %s placeholders
            where_parts = []
            params = []

            # Bounding box filter (viewport)
            if bbox:
                try:
                    coords = [float(x) for x in bbox.split(",")]
                    if len(coords) == 4:
                        min_lng, min_lat, max_lng, max_lat = coords
                        where_parts.append(
                            "ST_Intersects(b.geom, ST_MakeEnvelope(%s, %s, %s, %s, 4326))"
                        )
                        params.extend([min_lng, min_lat, max_lng, max_lat])
                except (ValueError, IndexError):
                    pass

            # Area filter
            if min_area is not None:
                where_parts.append("b.area_sq_ft >= %s")
                params.append(min_area)

            # Town filter
            if town_id is not None:
                where_parts.append("b.town_id = %s")
                params.append(town_id)

            # Utility filter
            if utility:
                where_parts.append("ut.elec ILIKE %s")
                params.append(f"%{utility}%")

            # AHJ score filter
            if min_ahj_score is not None:
                where_parts.append("a.ahj_score >= %s")
                params.append(min_ahj_score)

            # We only serve commercial/industrial buildings (buildings_ci) by default.
            # Optional: filter to one class.
            base_from = "buildings_ci b"
            if use_class:
                uc = use_class.lower().strip()
                if uc not in ("commercial", "industrial"):
                    raise HTTPException(status_code=400, detail="use_class must be commercial or industrial")
                where_parts.append("b.use_class = %s")
                params.append(uc)

            where_clause = "WHERE " + " AND ".join(where_parts) if where_parts else ""

            # Query: get buildings with joined data
            query = f"""
                SELECT 
                    b.struct_id,
                    b.town_id,
                    b.area_sq_ft,
                    b.use_class,
                    b.use_code,
                    b.base_code,
                    b.display_use_desc,
                    ST_AsGeoJSON(b.geom)::json AS geometry,
                    ut.town,
                    ut.elec AS utility,
                    ut.elec_label AS utility_label,
                    COALESCE(a.ahj_score, 0) AS ahj_score,
                    COALESCE(a.has_solar, false) AS has_solar,
                    COALESCE(a.has_battery, false) AS has_battery,
                    COALESCE(a.permit_count, 0) AS permit_count
                FROM {base_from}
                LEFT JOIN utility_towns ut ON b.town_id = ut.town_id
                LEFT JOIN ahj_scores a ON b.town_id = a.town_id
                {where_clause}
                ORDER BY b.area_sq_ft DESC
                LIMIT %s
            """
            params.append(limit)

            cur.execute(query, params)
            rows = cur.fetchall()

            # Calculate raw viability scores first
            raw_scores = []
            for row in rows:
                permit_count = row.get("permit_count", 0) or 0
                area = row.get("area_sq_ft", 0) or 0
                raw_scores.append(compute_viability(area, permit_count))
            
            # Normalize to 0-100 scale
            max_raw = max(raw_scores) if raw_scores and max(raw_scores) > 0 else 1
            normalized_scores = [min(100, (score / max_raw) * 100) for score in raw_scores]

            # Build GeoJSON FeatureCollection
            features = []
            for i, row in enumerate(rows):
                ahj = row.get("ahj_score", 0) or 0
                area = row.get("area_sq_ft", 0) or 0
                viability = normalized_scores[i]

                feature = {
                    "type": "Feature",
                    "properties": {
                        "struct_id": row.get("struct_id"),
                        "town_id": row.get("town_id"),
                        "town": row.get("town"),
                        "area_sq_ft": round(area, 2),
                        "use_class": row.get("use_class"),
                        "use_code": row.get("use_code"),
                        "base_code": row.get("base_code"),
                        "use_desc": row.get("display_use_desc"),
                        "utility": row.get("utility"),
                        "utility_label": row.get("utility_label"),
                        "ahj_score": ahj,
                        "has_solar": row.get("has_solar", False),
                        "has_battery": row.get("has_battery", False),
                        "permit_count": row.get("permit_count", 0),
                        "viability": round(viability, 1),
                    },
                    "geometry": row.get("geometry"),
                }
                features.append(feature)

            return {
                "type": "FeatureCollection",
                "features": features,
            }
    finally:
        conn.close()


@app.get("/api/utility")
def get_utility():
    # utility territory polygons as geojson
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute("""
                SELECT 
                    town_id,
                    town,
                    elec AS utility,
                    elec_label AS utility_label,
                    ST_AsGeoJSON(geom)::json AS geometry
                FROM utility_towns
                ORDER BY town
            """)
            rows = cur.fetchall()

            features = []
            for row in rows:
                features.append({
                    "type": "Feature",
                    "properties": {
                        "town_id": row.get("town_id"),
                        "town": row.get("town"),
                        "utility": row.get("utility"),
                        "utility_label": row.get("utility_label"),
                    },
                    "geometry": row.get("geometry"),
                })

            return {
                "type": "FeatureCollection",
                "features": features,
            }
    finally:
        conn.close()


@app.get("/api/ahj")
def get_ahj(town_id: Optional[int] = Query(None, description="Filter by TOWN_ID")):
    # ahj scores for all towns or one town
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            if town_id:
                cur.execute("""
                    SELECT a.*, ut.town
                    FROM ahj_scores a
                    JOIN utility_towns ut ON a.town_id = ut.town_id
                    WHERE a.town_id = %s
                """, (town_id,))
                row = cur.fetchone()
                if not row:
                    raise HTTPException(status_code=404, detail="Town not found")
                return dict(row)
            else:
                cur.execute("""
                    SELECT a.*, ut.town
                    FROM ahj_scores a
                    JOIN utility_towns ut ON a.town_id = ut.town_id
                    ORDER BY a.ahj_score DESC, ut.town
                """)
                rows = cur.fetchall()
                return {"towns": [dict(row) for row in rows]}
    finally:
        conn.close()


@app.get("/api/towns")
def get_towns():
    # list of towns (for dropdowns)
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute("""
                SELECT DISTINCT ut.town_id, ut.town, ut.elec AS utility
                FROM utility_towns ut
                ORDER BY ut.town
            """)
            rows = cur.fetchall()
            return {"towns": [dict(row) for row in rows]}
    finally:
        conn.close()


@app.get("/api/region_viability")
def get_region_viability(
    min_building_area: float = Query(25000, description="Only count buildings >= this area (sq ft)"),
    use_class: Optional[str] = Query(None, description="Optional: commercial|industrial"),
):
    # per-town viability for map shading (one row per town)
    conn = get_db()
    try:
        where_extra = ""
        params = [min_building_area]
        if use_class:
            uc = use_class.lower().strip()
            if uc not in ("commercial", "industrial"):
                raise HTTPException(status_code=400, detail="use_class must be commercial or industrial")
            where_extra = "AND b.use_class = %s"
            params.append(uc)

        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                SELECT
                    ut.town_id,
                    ut.town,
                    ut.elec AS utility,
                    ut.elec_label AS utility_label,
                    COALESCE(a.ahj_score, 0) AS ahj_score,
                    COALESCE(a.permit_count, 0) AS permit_count,
                    COALESCE(a.has_solar, false) AS has_solar,
                    COALESCE(a.has_battery, false) AS has_battery,
                    COUNT(b.*) AS building_count,
                    COALESCE(SUM(b.area_sq_ft), 0) AS total_area_sq_ft,
                    COALESCE(AVG(b.area_sq_ft), 0) AS avg_area_sq_ft
                FROM utility_towns ut
                LEFT JOIN ahj_scores a ON a.town_id = ut.town_id
                LEFT JOIN buildings_ci b
                  ON b.town_id = ut.town_id
                 AND b.area_sq_ft >= %s
                 """
                + where_extra
                + """
                GROUP BY
                    ut.town_id, ut.town, ut.elec, ut.elec_label,
                    a.ahj_score, a.permit_count, a.has_solar, a.has_battery
                ORDER BY ut.town
                """,
                params,
            )
            rows = cur.fetchall()

        # region score: blend of total area and building count, scaled by permit multiplier
        result = []
        for r in rows:
            permit_count = int(r.get("permit_count") or 0)
            total_area = float(r.get("total_area_sq_ft") or 0.0)
            building_count = int(r.get("building_count") or 0)

            if total_area > 0:
                permit_density = permit_count / (total_area / 1_000_000.0)
                if permit_density <= 1:
                    multiplier = 1.0
                else:
                    multiplier = 1.0 + min(1.0, (permit_density - 1) / 50.0)
            else:
                multiplier = compute_ahj_multiplier(permit_count)

            # 75% area (millions sq ft), 25% building count (normalized: 100 bldgs = 1.0)
            area_term = (total_area / 1_000_000.0) * multiplier
            count_term = min(building_count / 100.0, 3.0) * multiplier  # cap so count doesn't dominate
            score = 0.75 * area_term + 0.25 * count_term
            r["region_viability"] = round(score, 6)
            result.append(dict(r))

        return {"regions": result}
    finally:
        conn.close()


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
