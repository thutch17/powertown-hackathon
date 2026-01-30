#!/usr/bin/env bash
# Load parcel layers from MassGIS L3 GDB into Postgres.
# Requires: GDB_PATH (path to unzipped .gdb, e.g. data/statewide_parcel_data/MassGIS_L3_Parcels.gdb)
# Optional: DB_URL or DATABASE_URL (default: postgresql://localhost/powertown)

set -e
: "${GDB_PATH:?Set GDB_PATH to your MassGIS L3 .gdb path}"
DB_URL="${DB_URL:-${DATABASE_URL:-postgresql://localhost/powertown}}"

echo "Loading from $GDB_PATH into $DB_URL"

# Parcel polygons (can take a long time statewide)
OGR_ORGANIZE_POLYGONS=SKIP ogr2ogr -f PostgreSQL "$DB_URL" "$GDB_PATH" \
  -nln parcels L3_TAXPAR_POLY -progress -t_srs EPSG:4326 \
  -nlt GEOMETRY -skipfailures -makevalid \
  -lco GEOMETRY_NAME=geom

# Assessor table (use codes)
ogr2ogr -f PostgreSQL "$DB_URL" "$GDB_PATH" \
  -nln assess L3_ASSESS -progress

# Use code lookup
ogr2ogr -f PostgreSQL "$DB_URL" "$GDB_PATH" \
  -nln use_code_lut L3_UC_LUT -progress

echo "Done."
