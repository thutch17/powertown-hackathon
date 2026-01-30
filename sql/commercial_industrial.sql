-- Build commercial/industrial building mapping using MassGIS L3 parcels + assessor tables.
--
-- Prereqs (loaded via ogr2ogr, see notes below):
--   parcels        (from L3_TAXPAR_POLY; geom in EPSG:4326; has loc_id, town_id)
--   assess         (from L3_ASSESS; has loc_id, town_id, use_code, owner/site fields)
--   use_code_lut   (from L3_UC_LUT; has town_id, use_code, use_desc)
--
-- Your existing table:
--   buildings      (large buildings already filtered by area; has town_id, struct_id, geom)
--
-- This script creates:
--   - parcel_use: parcel-level use_code + base_code + use_class
--   - building_use: building -> parcel -> use_class mapping (materialized)
--   - buildings_ci: view of buildings filtered to commercial/industrial only
--
-- Run:
--   psql "$DATABASE_URL" -f sql/commercial_industrial.sql

-- Make this script re-runnable (drop dependents first)
DROP VIEW IF EXISTS buildings_ci CASCADE;
DROP MATERIALIZED VIEW IF EXISTS building_use CASCADE;
DROP VIEW IF EXISTS parcel_use CASCADE;

-- Helpful indexes (safe to run multiple times)
CREATE INDEX IF NOT EXISTS idx_parcels_loc_id ON parcels (loc_id);
CREATE INDEX IF NOT EXISTS idx_parcels_town_id ON parcels (town_id);
CREATE INDEX IF NOT EXISTS idx_parcels_geom ON parcels USING GIST (geom);

CREATE INDEX IF NOT EXISTS idx_assess_loc_id ON assess (loc_id);
CREATE INDEX IF NOT EXISTS idx_assess_town_use ON assess (town_id, use_code);

CREATE INDEX IF NOT EXISTS idx_use_code_lut_key ON use_code_lut (town_id, use_code);

-- Normalize the assessor use code down to a 3-digit base code
-- Example: '0302' -> 302, '400C' -> 400, '4010' -> 401, '111 ' -> 111
CREATE OR REPLACE VIEW parcel_use AS
SELECT
  p.loc_id,
  p.town_id,
  trim(a.use_code)::varchar(4) AS use_code,
  (regexp_match(trim(a.use_code), '^\s*0*([0-9]{3})'))[1]::int AS base_code,
  CASE
    WHEN (regexp_match(trim(a.use_code), '^\s*0*([0-9]{3})'))[1]::int BETWEEN 300 AND 399 THEN 'commercial'
    WHEN (regexp_match(trim(a.use_code), '^\s*0*([0-9]{3})'))[1]::int BETWEEN 400 AND 499 THEN 'industrial'
    ELSE NULL
  END AS use_class,
  u.use_desc
FROM parcels p
JOIN assess a
  ON a.loc_id = p.loc_id
-- Prefer town-specific use_desc when available, otherwise fall back to statewide (TOWN_ID=0).
LEFT JOIN LATERAL (
  SELECT use_desc
  FROM use_code_lut
  WHERE town_id IN (a.town_id, 0)
    AND (
      -- best: exact match on the raw code string (after trim)
      trim(use_code) = trim(a.use_code)
      OR
      -- fallback: match on the 3-digit base code extracted from the LUT's use_code
      (regexp_match(trim(use_code), '^\s*0*([0-9]{3})'))[1]::int
        = (regexp_match(trim(a.use_code), '^\s*0*([0-9]{3})'))[1]::int
    )
  ORDER BY
    CASE WHEN town_id = a.town_id THEN 0 ELSE 1 END,
    CASE WHEN trim(use_code) = trim(a.use_code) THEN 0 ELSE 1 END,
    length(trim(use_code)) ASC
  LIMIT 1
) u ON true;

-- Map each (large) building to a parcel by point-in-polygon and attach use_class.
-- Using ST_PointOnSurface keeps the point inside the footprint geometry.
CREATE MATERIALIZED VIEW building_use AS
SELECT
  b.id        AS building_id,
  b.struct_id,
  b.town_id,
  b.area_sq_ft,
  m.loc_id,
  m.use_code,
  m.base_code,
  m.use_class,
  m.use_desc
FROM buildings b
JOIN LATERAL (
  -- Pick a single best parcel match per building to avoid duplicates.
  -- We restrict to same town_id for performance and correctness.
  SELECT
    pu.loc_id,
    pu.use_code,
    pu.base_code,
    pu.use_class,
    pu.use_desc
  FROM parcels p
  JOIN parcel_use pu ON pu.loc_id = p.loc_id
  WHERE p.town_id = b.town_id
    AND pu.base_code BETWEEN 300 AND 499
    AND ST_Intersects(p.geom, ST_PointOnSurface(b.geom))
  ORDER BY COALESCE(p.shape_area, 0) ASC, pu.base_code ASC
  LIMIT 1
) m ON true;

CREATE UNIQUE INDEX IF NOT EXISTS idx_building_use_building_id ON building_use (building_id);
CREATE INDEX IF NOT EXISTS idx_building_use_use_class ON building_use (use_class);
CREATE INDEX IF NOT EXISTS idx_building_use_base_code ON building_use (base_code);

-- Convenience view: only commercial/industrial buildings (large ones)
CREATE OR REPLACE VIEW buildings_ci AS
SELECT
  b.*,
  bu.use_class,
  bu.base_code,
  bu.use_code,
  bu.use_desc,
  COALESCE(bu.use_desc, bcl.base_desc) AS display_use_desc,
  bu.loc_id
FROM buildings b
JOIN building_use bu ON bu.building_id = b.id
LEFT JOIN base_code_lut bcl ON bcl.base_code = bu.base_code;

