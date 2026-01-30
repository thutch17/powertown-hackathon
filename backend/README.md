# Battery Prospecting API

FastAPI backend serving buildings, utility territories, and AHJ scores from Postgres/PostGIS.

## Setup

1. Install dependencies:
```bash
pip install -r requirements.txt
```

2. Ensure `.env` in the project root has `DATABASE_URL` set.

## Run

```bash
# Development server (auto-reload)
uvicorn main:app --reload

# Or production
uvicorn main:app --host 0.0.0.0 --port 8000
```

Server runs at `http://localhost:8000`

## API Endpoints

- `GET /` - API info
- `GET /api/buildings` - Buildings GeoJSON
  - Query params: `bbox`, `min_area`, `town_id`, `utility`, `min_ahj_score`, `limit`
- `GET /api/utility` - Utility territories GeoJSON
- `GET /api/ahj` - AHJ scores (all towns or `?town_id=X`)
- `GET /api/towns` - List of towns for dropdowns

## Example Requests

```bash
# Get buildings in a bounding box (Massachusetts viewport)
curl "http://localhost:8000/api/buildings?bbox=-73.5,41.0,-69.9,42.9&limit=100"

# Get large buildings (>= 50000 sq ft) in Boston
curl "http://localhost:8000/api/buildings?town_id=35&min_area=50000"

# Get buildings with high AHJ score
curl "http://localhost:8000/api/buildings?min_ahj_score=4"

# Get utility territories
curl "http://localhost:8000/api/utility"

# Get AHJ scores
curl "http://localhost:8000/api/ahj"
```

## Docs

Interactive API docs at:
- Swagger: http://localhost:8000/docs
- ReDoc: http://localhost:8000/redoc
