# Frontend

Simple React + Leaflet map that colors MA towns by `region_viability`.

## Run

Make sure the backend is running on `http://127.0.0.1:8000`:

```bash
cd backend
uvicorn main:app --reload
```

Then start the frontend:

```bash
cd frontend
npm install
npm run dev
```

Open the URL Vite prints (usually `http://127.0.0.1:5173`).

## What it calls

- `GET /api/utility` (GeoJSON polygons)
- `GET /api/region_viability?min_building_area=25000` (per-town aggregated score)

