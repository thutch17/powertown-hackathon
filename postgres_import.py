#!/usr/bin/env python3

import csv
import json
import os
import sys
from pathlib import Path

try:
    import psycopg2
    from psycopg2.extras import execute_values
except ImportError:
    sys.exit("pip install psycopg2-binary")

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parent / ".env")
except ImportError:
    pass  # DATABASE_URL can still come from the environment

# Paths relative to repo root
ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
UTILITY_GEOJSON = DATA / "utility_providers.geojson"
BUILDINGS_GEOJSON = DATA / "all_building_structures.geojson"
TOWNNAME_LOOKUP_CSV = DATA / "townname_lookup.csv"
BOSTON_PERMITS_CSV = DATA / "boston_approved_building_permits.csv"
CAMBRIDGE_SOLAR_GEOJSON = DATA / "cambridge_solar_permits.geojson"
SOMERVILLE_PERMITS_CSV = DATA / "somerville_permits.csv"

# Boston / Cambridge / Somerville TOWN_ID (MassGIS)
BOSTON_TOWN_ID = 35
CAMBRIDGE_TOWN_ID = 49
SOMERVILLE_TOWN_ID = 274

# Only load buildings with area >= this (sq ft). ~15k–35k features at 25k.
AREA_MIN_SQFT = 25000

BATCH_SIZE = 2000


def get_conn():
    url = os.environ.get("DATABASE_URL") or (sys.argv[1] if len(sys.argv) > 1 else None)
    if not url:
        raise SystemExit("Set DATABASE_URL or pass connection string as first arg")
    return psycopg2.connect(url)


def load_utility_towns(conn):
    print("Loading utility_towns from", UTILITY_GEOJSON)
    with open(UTILITY_GEOJSON) as f:
        data = json.load(f)

    with conn.cursor() as cur:
        cur.execute("TRUNCATE utility_towns RESTART IDENTITY CASCADE;")
        for f in data["features"]:
            p = f.get("properties", {})
            geom = json.dumps(f["geometry"])
            cur.execute(
                """
                INSERT INTO utility_towns (town_id, town, elec, elec_label, geom)
                VALUES (%s, %s, %s, %s, ST_GeomFromGeoJSON(%s))
                """,
                (
                    p.get("TOWN_ID"),
                    p.get("TOWN", ""),
                    p.get("ELEC"),
                    p.get("ELEC_LABEL"),
                    geom,
                ),
            )
    conn.commit()
    print("  ->", len(data["features"]), "rows")


def load_towns(conn):
    """Load distinct town_id, town, county from townname_lookup.csv into towns."""
    print("Loading towns from", TOWNNAME_LOOKUP_CSV)
    if not TOWNNAME_LOOKUP_CSV.exists():
        print("  -> file missing, skip")
        return
    seen = {}
    with open(TOWNNAME_LOOKUP_CSV, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            tid = row.get("TOWN_ID")
            if not tid or tid in seen:
                continue
            seen[tid] = (int(tid), (row.get("TOWN") or "").strip(), (row.get("COUNTY") or "").strip())
    rows = list(seen.values())
    with conn.cursor() as cur:
        cur.execute("TRUNCATE towns RESTART IDENTITY CASCADE;" if rows else "SELECT 1;")
        for r in rows:
            cur.execute(
                "INSERT INTO towns (town_id, town, county) VALUES (%s, %s, %s) ON CONFLICT (town_id) DO UPDATE SET town = EXCLUDED.town, county = EXCLUDED.county",
                (r[0], r[1], r[2]),
            )
    conn.commit()
    print("  ->", len(rows), "rows")


def load_buildings(conn):
    print("Loading buildings (AREA_SQ_FT >=", AREA_MIN_SQFT, ") from", BUILDINGS_GEOJSON)
    if not BUILDINGS_GEOJSON.exists():
        print("  -> file missing, skip")
        return

    with conn.cursor() as cur:
        cur.execute("TRUNCATE buildings RESTART IDENTITY CASCADE;")

    total, batch = 0, []
    with open(BUILDINGS_GEOJSON) as f:
        # Skip FeatureCollection header: {"type" ... "features": [
        for _ in range(5):
            next(f)
        for line in f:
            line = line.strip().rstrip(",")
            if line in ("]", ""):
                break
            try:
                feat = json.loads(line)
            except json.JSONDecodeError:
                continue
            p = feat.get("properties") or {}
            area = p.get("AREA_SQ_FT")
            if area is None or float(area) < AREA_MIN_SQFT:
                continue
            town_id = p.get("TOWN_ID")
            struct_id = str(p.get("STRUCT_ID", ""))
            geom = json.dumps(feat.get("geometry"))
            if not struct_id or town_id is None:
                continue
            batch.append((struct_id, int(town_id), float(area), geom))
            if len(batch) >= BATCH_SIZE:
                with conn.cursor() as cur:
                    execute_values(
                        cur,
                        """
                        INSERT INTO buildings (struct_id, town_id, area_sq_ft, geom)
                        VALUES %s
                        """,
                        batch,
                        template="(%s, %s, %s, ST_GeomFromGeoJSON(%s))",
                    )
                conn.commit()
                total += len(batch)
                print("  ->", total, "rows")
                batch = []

        if batch:
            with conn.cursor() as cur:
                for r in batch:
                    cur.execute(
                        "INSERT INTO buildings (struct_id, town_id, area_sq_ft, geom) VALUES (%s, %s, %s, ST_GeomFromGeoJSON(%s))",
                        (r[0], r[1], r[2], r[3]),
                    )
            conn.commit()
            total += len(batch)
    print("  -> total", total, "rows")


def load_ahj_from_permits(conn):
    """Seed ahj_scores for all towns from utility_towns; fill Boston/Cambridge from real permit data."""
    print("Loading ahj_scores (all towns + Boston/Cambridge from permits)")
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO ahj_scores (town_id, ahj_score, has_solar, has_battery, permit_count)
            SELECT town_id, 1, false, false, 0 FROM utility_towns
            ON CONFLICT (town_id) DO UPDATE SET updated_at = NOW()
            """
        )
    conn.commit()

    # Cambridge: solar permits GeoJSON
    if CAMBRIDGE_SOLAR_GEOJSON.exists():
        with open(CAMBRIDGE_SOLAR_GEOJSON) as f:
            data = json.load(f)
        n = len(data.get("features", []))
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE ahj_scores SET permit_count = %s, has_solar = true, ahj_score = LEAST(5, GREATEST(1, (%s / 500)::int))
                WHERE town_id = %s
                """,
                (n, n, CAMBRIDGE_TOWN_ID),
            )
        conn.commit()
        print("  -> Cambridge: permit_count =", n, "(solar)")

    # Boston: filter approved building permits for solar/battery in description or permittypedescr
    if BOSTON_PERMITS_CSV.exists():
        solar_count, battery_count = 0, 0
        with open(BOSTON_PERMITS_CSV, newline="", encoding="utf-8", errors="replace") as f:
            r = csv.DictReader(f)
            for row in r:
                d = (row.get("description") or "").lower()
                p = (row.get("permittypedescr") or "").lower()
                t = d + " " + p
                if "solar" in t:
                    solar_count += 1
                if "battery" in t:
                    battery_count += 1
        with conn.cursor() as cur:
            total = solar_count + battery_count
            cur.execute(
                """
                UPDATE ahj_scores
                SET permit_count = %s, has_solar = %s, has_battery = %s,
                    ahj_score = LEAST(5, GREATEST(1, (%s / 5000)::int))
                WHERE town_id = %s
                """,
                (total, solar_count > 0, battery_count > 0, total, BOSTON_TOWN_ID),
            )
        conn.commit()
        print("  -> Boston: permit_count =", solar_count + battery_count, "(solar:", solar_count, ", battery:", battery_count, ")")

    # Somerville: permits CSV (uses "work" and "type" columns)
    if SOMERVILLE_PERMITS_CSV.exists():
        load_city_permits_from_csv(
            conn, 
            SOMERVILLE_PERMITS_CSV, 
            "Somerville", 
            SOMERVILLE_TOWN_ID,
            description_col="work",
            permit_type_col="type"
        )


def load_city_permits_from_csv(conn, csv_path: Path, town_name: str, town_id: int, 
                                description_col: str = "description", 
                                permit_type_col: str = "permittypedescr"):
    """
    Generic helper to load permit data from CSV for any city.
    
    Args:
        conn: Database connection
        csv_path: Path to CSV file
        town_name: Town name (for logging)
        town_id: TOWN_ID from utility_towns table
        description_col: Column name containing permit description
        permit_type_col: Column name containing permit type
    """
    print(f"Loading permits for {town_name} (town_id={town_id}) from {csv_path}")
    if not csv_path.exists():
        print(f"  -> file missing, skip")
        return
    
    solar_count, battery_count = 0, 0
    with open(csv_path, newline="", encoding="utf-8", errors="replace") as f:
        r = csv.DictReader(f)
        for row in r:
            d = (row.get(description_col) or "").lower()
            p = (row.get(permit_type_col) or "").lower()
            t = d + " " + p
            if "solar" in t or "photovoltaic" in t or "pv" in t:
                solar_count += 1
            if "battery" in t or "energy storage" in t or "ess" in t or "bess" in t:
                battery_count += 1
    
    total = solar_count + battery_count
    if total == 0:
        print(f"  -> {town_name}: no solar/battery permits found")
        return
    
    with conn.cursor() as cur:
        # Add to existing permit_count (in case multiple sources)
        cur.execute(
            """
            UPDATE ahj_scores
            SET permit_count = permit_count + %s,
                has_solar = has_solar OR %s,
                has_battery = has_battery OR %s
            WHERE town_id = %s
            """,
            (total, solar_count > 0, battery_count > 0, town_id),
        )
    conn.commit()
    print(f"  -> {town_name}: +{total} permits (solar: {solar_count}, battery: {battery_count})")


def main():
    conn = get_conn()
    conn.autocommit = False
    try:
        load_utility_towns(conn)
        load_towns(conn)
        load_buildings(conn)
        load_ahj_from_permits(conn)
    finally:
        conn.close()
    print("Done.")


if __name__ == "__main__":
    main()
