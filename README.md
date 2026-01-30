# MA battery prospecting map

map and export ranked lists of Massachusetts commercial/industrial buildings, scored by building size and town permit history (solar/battery). filter by town, utility, AHJ score, export leads to CSV.

---

## design write-up

**1. what did you build?**  
a map + list tool for finding good battery-storage prospects in Massachusetts. you visually can see large commercial and industrial buildings, which town they’re in, and the current utility owner and viability score for each town. you can filter opportunities by town, utility, AHJ score, and building size; see the map update and export top towns and top buildings to CSV so you can focus in on the specific opportunities. the overall goal is to have an interactive, visual way to target new battery opportunities and easily plug in any new way to score towns/buildings.

**2. what data did you use?**  
MassGIS had a dataset for all building footprints in MA, town-level utility territories, and L3 parcels + assessor use codes so we only show commercial/industrial. this was filtered to take a minimum area we want to focus on as well as using only commercial/industrial buildings according to the tax assessor use codes. each assessor code lies within a building footprint, so they were matched in postgres. this also includes permit data from Boston, Cambridge, and Somerville to score towns by how permit-friendly they are (AHJ score). the rest of the state is stubbed with baseline AHJ so the app works everywhere; i focused on the map and scoring rather than scraping every county.

**3. what insight does it create?**  
“where should we look first?” you get a ranked view by town and by building. towns with more solar/battery permits score higher since they’re used to this stuff and probably more receptive. bigger commercial/industrial buildings in those towns score higher since they generally consume more energy and are more willing to invest in battery infrastructure. this helps so as to not target opportunities blind, and you can easily look and export good targets in energy-friendly areas.

**4. how does it help us win?**  
this would help since it would be much better at generating leads than blindly shifting through old permits. instead of manually looking for opportunities, there's an interactive map, filters, and a one-click CSV of top towns and top buildings. this way you can easily see and find buildings/towns to target. users can prioritize by geography, utility, building size, and “has this town done solar/battery before?” and spend time on the right prospects.

**5. what would you build next?**  
the weakest part is definitely the scoring/ranking, it's a little arbitrary at the moment since figured the app should be the priority and it's very very easy to change in code. right now it basically is just based on size/number of buildings alongside basic permit information. i would collect and add in more permit data so AHJ isn’t stubbed for the whole state. more data like any sort of public financial records for buildings would also be super helpful to contribute to the scoring, since those who can afford investing into energy can score higher. i'd also add addresses on buildings and in the CSV so you can plug leads straight into outreach. overall just would tie in real load/demand data where we can get it so viability isn’t just size + AHJ. also filters and buildings take a second to load, which is fixable with more time when not cramming it in with first week of semester craziness.

---

**setup instructions**  
if you want to run it and there's any issues just lmk at tatehutchins@princeton.edu

## prerequisites

- **PostgreSQL** (14+) with **PostGIS**
- **Python** 3.9+
- **Node.js** 18+ and npm
- **GDAL** (for parcel import; `brew install gdal` on macOS)

## quick start

### 1. database and schema

create a database and enable PostGIS:

```bash
createdb powertown   # or your DB name
psql -d powertown -c "CREATE EXTENSION IF NOT EXISTS postgis;"
psql -d powertown -f schema.sql
```

this is needed for the data storage and to store geometric objects efficiently in postgres.

### 2. environment

in the project root, create a `.env` file:

```
DATABASE_URL=postgresql://localhost/powertown
```

adjust host/db name if needed. set to the postgres server that was created

### 3. load base data

NOTE: the data was too large to upload to github, so it can be downloaded here: https://drive.google.com/drive/folders/1RF5N1GMcRfMiiMn_wJ24wLzYGF58KdZV?usp=sharing
after downloading, add all as is in the /data folder

from the project root, with `DATABASE_URL` set:

```bash
# load .env into current shell (optional; postgres_import also loads it)
set -a && source .env && set +a

# load utility territories, towns, large buildings, permit-based AHJ data
python postgres_import.py
```
this loads env variables and transfers the raw data from the data/ folder into nicer storage in postgres

required files in `data/`:

- `utility_providers.geojson`
- `all_building_structures.geojson`
- `townname_lookup.csv`
- `boston_approved_building_permits.csv`
- `cambridge_solar_permits.geojson`
- `somerville_permits.csv`

### 4. parcel data and C/I classification (required for map buildings)

the app only shows commercial/industrial buildings, using MassGIS L3 parcel and assessor data. you need to load parcels and related tables, then build the C/I view.

**4a. load parcel layers from the MassGIS GDB**

set `GDB_PATH` to your unzipped `.gdb` (e.g. `data/statewide_parcel_data/MassGIS_L3_Parcels.gdb`). optionally set `DB_URL` or use `DATABASE_URL` from `.env`. with GDAL installed, run:

```bash
export GDB_PATH="data/statewide_parcel_data/MassGIS_L3_Parcels.gdb"
# export DB_URL="postgresql://localhost/powertown"   # optional; defaults to this or $DATABASE_URL
./scripts/load_parcels.sh
```

optional `base_code_lut` table (base_code, base_desc) improves display labels; schema.sql already creates it.

**4b. build commercial/industrial views**

after `buildings`, `parcels`, `assess`, and `use_code_lut` are loaded (and `base_code_lut` exists—schema.sql creates it):

```bash
psql "$DATABASE_URL" -f sql/commercial_industrial.sql
```

this loads in a new table of just the commercial/industrial buildings we are interested in.

### 5. run the backend

```bash
cd backend
pip install -r requirements.txt
uvicorn main:app --reload
```

API at **http://127.0.0.1:8000**, docs at **http://127.0.0.1:8000/docs**

### 6. run the frontend

in a new terminal:

```bash
cd frontend
npm install
npm run dev
```

open **http://localhost:5173** (or whatever the above commands print). frontend proxies `/api` to the backend.

---

## one-time setup summary

| step | command |
|------|--------|
| create DB + PostGIS | `createdb powertown && psql -d powertown -c "CREATE EXTENSION postgis;"` |
| schema | `psql -d powertown -f schema.sql` |
| base data | `python postgres_import.py` (after setting `DATABASE_URL`) |
| parcels + assess + use_code_lut | `GDB_PATH=path/to/.gdb ./scripts/load_parcels.sh` |
| C/I views | `psql "$DATABASE_URL" -f sql/commercial_industrial.sql` |
| backend | `cd backend && uvicorn main:app --reload` |
| frontend | `cd frontend && npm install && npm run dev` |

## data sources

- **buildings:** MassGIS Building Structures (2-D), filtered to area ≥ 25k sq ft.
- **utility territories:** MassGIS / EIA utility service areas (town-level).
- **permits:** Boston Approved Building Permits, Cambridge Solar Installation Permits, Somerville Permits (solar/battery keywords). note: these are at the county level and have varying ability, so for sake of time and to focus on the app rather than scraping data, the rest of the counties are stubbed out with AHJ score 1.
- **parcel / use class:** MassGIS L3 Parcels and Assessor tables (commercial/industrial via use codes 300–499).
