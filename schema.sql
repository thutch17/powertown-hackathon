-- PostGIS schema for battery prospecting (Massachusetts)
-- Run after: psql -f sql/00_bootstrap.sql (or CREATE EXTENSION postgis; once per DB)

-- Town names / TOWN_ID lookup (from MassGIS townname_lookup; one row per town)
CREATE TABLE IF NOT EXISTS towns (
  town_id     INTEGER PRIMARY KEY,
  town        TEXT NOT NULL,
  county      TEXT
);
CREATE INDEX IF NOT EXISTS idx_towns_town ON towns (town);

-- Utility territory: one polygon per MA town (351 rows)
CREATE TABLE IF NOT EXISTS utility_towns (
  id          SERIAL PRIMARY KEY,
  town_id     INTEGER NOT NULL UNIQUE,
  town        TEXT NOT NULL,
  elec        TEXT,
  elec_label  TEXT,
  geom        GEOMETRY(Geometry, 4326) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_utility_towns_geom ON utility_towns USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_utility_towns_town_id ON utility_towns (town_id);

-- Large buildings (pre-filtered, e.g. AREA_SQ_FT >= 25000)
CREATE TABLE IF NOT EXISTS buildings (
  id          BIGSERIAL PRIMARY KEY,
  struct_id   TEXT NOT NULL,
  town_id     INTEGER NOT NULL,
  area_sq_ft  DOUBLE PRECISION NOT NULL,
  geom        GEOMETRY(Geometry, 4326) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_buildings_geom ON buildings USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_buildings_town_id ON buildings (town_id);
CREATE INDEX IF NOT EXISTS idx_buildings_area ON buildings (area_sq_ft DESC);

-- AHJ / permit exposure by town (stub or joined from permit data)
CREATE TABLE IF NOT EXISTS ahj_scores (
  town_id           INTEGER PRIMARY KEY,
  ahj_score         SMALLINT NOT NULL DEFAULT 1,   -- baseline 1 so viability isn't zeroed out
  has_solar         BOOLEAN NOT NULL DEFAULT FALSE,
  has_battery       BOOLEAN NOT NULL DEFAULT FALSE,
  permit_count      INTEGER DEFAULT 0,
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ahj_ahj_score ON ahj_scores (ahj_score DESC);

-- Optional: base code descriptions for C/I building labels (used by buildings_ci view)
CREATE TABLE IF NOT EXISTS base_code_lut (
  base_code  INTEGER PRIMARY KEY,
  base_desc  TEXT
);

-- Optional: viability score cache per building (computed from area + AHJ)
-- Skip if you compute on-the-fly in the API.
-- CREATE TABLE IF NOT EXISTS building_scores (
--   struct_id   TEXT PRIMARY KEY,
--   viability   DOUBLE PRECISION NOT NULL,
--   updated_at  TIMESTAMPTZ DEFAULT NOW()
-- );
