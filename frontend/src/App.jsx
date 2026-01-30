import { useEffect, useMemo, useRef, useState } from "react";
import { GeoJSON, MapContainer, TileLayer, useMap, useMapEvents } from "react-leaflet";
import L from "leaflet";
import "leaflet.pattern";

function colorForScore(score) {
  // Simple 5-bucket ramp
  if (score == null) return "#e5e7eb";
  if (score <= 0.5) return "#e0f2fe";
  if (score <= 1.5) return "#93c5fd";
  if (score <= 3.0) return "#60a5fa";
  if (score <= 6.0) return "#2563eb";
  return "#1e3a8a";
}

function colorForUseClass(useClass) {
  if (useClass === "industrial") return "#7c3aed"; // purple
  if (useClass === "commercial") return "#f97316"; // orange
  return "#111827";
}

const UTILITY_PALETTE = [
  "#2563eb", // blue - contrasts with orange
  "#16a34a", // green - contrasts with both
  "#0891b2", // teal - contrasts with orange
  "#dc2626", // red - distinct from orange
  "#eab308", // yellow - contrasts with purple
  "#0ea5e9", // sky blue - contrasts with orange
  "#10b981", // emerald - contrasts with both
  "#6366f1", // indigo - distinct from purple
];

function colorForUtility(label) {
  const s = (label || "Unknown").toString();
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return UTILITY_PALETTE[h % UTILITY_PALETTE.length];
}

function normalizeUtilityLabel(label) {
  const raw = (label || "").toString();
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  const companies = new Set();
  for (const p of parts.length ? parts : [raw]) {
    const s = p.toLowerCase();
    if (s.includes("municipal")) companies.add("Municipal");
    if (s.includes("national grid")) companies.add("National Grid");
    if (s.includes("eversource")) companies.add("Eversource");
    if (s.includes("unitil")) companies.add("Unitil");
  }

  if (companies.size === 0) {
    return raw.replace(/\s*d\/b\/a\s*.*/i, "").trim() || "Unknown";
  }
  if (companies.size === 1) return Array.from(companies)[0];
  return `Mixed: ${Array.from(companies).sort().join(" + ")}`;
}

function boundsToBbox(bounds) {
  const sw = bounds.getSouthWest();
  const ne = bounds.getNorthEast();
  return `${sw.lng},${sw.lat},${ne.lng},${ne.lat}`;
}

function exportToCSV(data, filename) {
  if (!data || data.length === 0) return;
  
  const headers = Object.keys(data[0]);
  const csvContent = [
    headers.join(","),
    ...data.map((row) =>
      headers
        .map((header) => {
          const value = row[header];
          // Escape quotes and wrap in quotes if contains comma, quote, or newline
          if (value == null) return "";
          const str = String(value);
          if (str.includes(",") || str.includes('"') || str.includes("\n")) {
            return `"${str.replace(/"/g, '""')}"`;
          }
          return str;
        })
        .join(",")
    ),
  ].join("\n");

  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.setAttribute("href", url);
  link.setAttribute("download", filename);
  link.style.visibility = "hidden";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function BuildingsLayer({ enabled, minArea, minAhjScore, utilityFilter, townFilter }) {
  const [data, setData] = useState(null);
  const abortRef = useRef(null);
  const lastKeyRef = useRef(null);
  const loadedFeaturesRef = useRef(new Map()); // struct_id -> feature

  async function fetchBuildings(bounds, zoom) {
    if (!enabled.commercial && !enabled.industrial) {
      setData(null);
      loadedFeaturesRef.current.clear();
      return;
    }
    const bbox = boundsToBbox(bounds);
    const key = `${bbox}|${minArea}|${minAhjScore ?? ""}|${utilityFilter ?? ""}|${townFilter ?? ""}`;
    if (lastKeyRef.current === key) return;
    lastKeyRef.current = key;

    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    // Dynamic limit based on zoom: zoomed out (low zoom) needs more buildings
    // Zoom 8-9 (statewide): 5000 per class
    // Zoom 10-11 (regional): 3000 per class  
    // Zoom 12+ (local): 1000 per class
    const limit = zoom <= 9 ? 5000 : zoom <= 11 ? 3000 : 1000;

    const urls = [];
    const extraParams = [];
    // Only send AHJ filter when user actually raises it above baseline.
    // Sending min_ahj_score=1 can unintentionally filter out towns that have NULL ahj_scores rows.
    if (minAhjScore != null && minAhjScore > 1) {
      extraParams.push(`min_ahj_score=${encodeURIComponent(minAhjScore)}`);
    }
    if (utilityFilter) {
      extraParams.push(`utility=${encodeURIComponent(utilityFilter)}`);
    }
    const extraQuery = extraParams.length ? `&${extraParams.join("&")}` : "";
    if (enabled.commercial) {
      urls.push(
        `/api/buildings?bbox=${encodeURIComponent(bbox)}&min_area=${encodeURIComponent(
          minArea
        )}&use_class=commercial&limit=${limit}${extraQuery}`
      );
    }
    if (enabled.industrial) {
      urls.push(
        `/api/buildings?bbox=${encodeURIComponent(bbox)}&min_area=${encodeURIComponent(
          minArea
        )}&use_class=industrial&limit=${limit}${extraQuery}`
      );
    }

    const results = await Promise.all(
      urls.map(async (url) => {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`buildings: ${res.status}`);
        return res.json();
      })
    );

    const newFeatures = results.flatMap((fc) => fc?.features || []);
    // Accumulate: merge new features with existing ones, dedupe by struct_id
    newFeatures.forEach((f) => {
      const sid = f?.properties?.struct_id;
      if (sid) loadedFeaturesRef.current.set(sid, f);
    });

    // Apply client-side town filter if provided
    let features = Array.from(loadedFeaturesRef.current.values());
    if (townFilter) {
      const needle = townFilter.toLowerCase();
      features = features.filter(
        (f) => (f?.properties?.town || "").toLowerCase().includes(needle)
      );
    }

    setData({ type: "FeatureCollection", features });
  }

  const mapRef = useRef(null);
  const map = useMap();
  const [zoom, setZoom] = useState(null);

  // Ensure buildings render above town polygons and are clickable
  useEffect(() => {
    if (!map) return;
    const paneName = "buildingsPane";
    if (!map.getPane(paneName)) {
      const pane = map.createPane(paneName);
      // Higher than default overlayPane (400) so it sits above UtilityTownsLayer
      pane.style.zIndex = 650;
    }
  }, [map]);

  // Initial fetch when map is ready
  useEffect(() => {
    if (map && (enabled.commercial || enabled.industrial)) {
      mapRef.current = map;
      // Small delay to ensure map bounds are ready
      const timer = setTimeout(() => {
        try {
          const bounds = map.getBounds();
          if (bounds.isValid()) {
            fetchBuildings(bounds, map.getZoom()).catch(() => {});
          }
        } catch (e) {
          // Map might not be fully ready yet, will retry on next event
        }
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [map, enabled.commercial, enabled.industrial]);

  useMapEvents({
    moveend(e) {
      mapRef.current = e.target;
      setZoom(e.target.getZoom());
      fetchBuildings(e.target.getBounds(), e.target.getZoom()).catch(() => {});
    },
    zoomend(e) {
      mapRef.current = e.target;
      setZoom(e.target.getZoom());
      fetchBuildings(e.target.getBounds(), e.target.getZoom()).catch(() => {});
    },
  });

  // Reset and refetch when commercial/industrial toggles or filters (including minArea) change
  useEffect(() => {
    loadedFeaturesRef.current.clear();
    setData(null);
    lastKeyRef.current = null;
    // Immediately refetch for current viewport
    if (mapRef.current && (enabled.commercial || enabled.industrial)) {
      fetchBuildings(mapRef.current.getBounds(), mapRef.current.getZoom()).catch(() => {});
    }
  }, [enabled.commercial, enabled.industrial, minArea, minAhjScore, utilityFilter, townFilter]);

  if (!enabled.commercial && !enabled.industrial) return null;
  if (!data || data.features.length === 0) return null;

  return (
    <GeoJSON
      data={data}
      pane="buildingsPane"
      style={(feature) => {
        const useClass = feature?.properties?.use_class;
        const z = zoom ?? map?.getZoom?.() ?? 12;
        const isZoomedOut = z <= 9;
        return {
          color: colorForUseClass(useClass),
          weight: isZoomedOut ? 2 : 1,
          opacity: isZoomedOut ? 0.9 : 0.7,
          fillColor: colorForUseClass(useClass),
          fillOpacity: isZoomedOut ? 0.4 : 0.25,
        };
      }}
      onEachFeature={(feature, layer) => {
        const p = feature.properties || {};
        const html = `
          <div style="font-family: system-ui; font-size: 12px;">
            <div style="font-weight: 700; margin-bottom: 6px;">${p.use_class || "unknown"} building</div>
            <div><b>Town</b>: ${p.town || ""}</div>
            <div><b>Area</b>: ${Math.round(p.area_sq_ft || 0).toLocaleString()} sq ft</div>
            <div><b>Viability</b>: ${(p.viability || 0).toFixed(1)}/100</div>
            <div><b>AHJ score</b>: ${p.ahj_score || 0}</div>
            <div><b>Use desc</b>: ${p.use_desc || ""}</div>
          </div>
        `;
        layer.bindPopup(html);
      }}
    />
  );
}

function parseMixedCompanies(label) {
  // "Mixed: Eversource + National Grid" -> ["Eversource","National Grid"]
  if (!label?.startsWith("Mixed:")) return [];
  return label
    .replace("Mixed:", "")
    .split("+")
    .map((s) => s.trim())
    .filter(Boolean);
}

function UtilityTownsLayer({ data, shadingMode }) {
  const map = useMap();
  const patternsRef = useRef(new Map()); // key -> pattern

  // Ensure towns are clickable, but below buildings
  useEffect(() => {
    if (!map) return;
    const paneName = "townsPane";
    if (!map.getPane(paneName)) {
      const pane = map.createPane(paneName);
      // Default overlayPane is 400; keep towns around there, below buildingsPane (650)
      pane.style.zIndex = 400;
    }
  }, [map]);

  const getPattern = (a, b) => {
    const key = `${a}__${b}`;
    if (patternsRef.current.has(key)) return patternsRef.current.get(key);
    const pattern = new L.StripePattern({
      color: colorForUtility(a),
      spaceColor: colorForUtility(b),
      weight: 6,
      spaceWeight: 6,
      angle: 45,
      opacity: 0.8,
      spaceOpacity: 0.8,
    });
    pattern.addTo(map);
    patternsRef.current.set(key, pattern);
    return pattern;
  };

  if (!data) return null;

  return (
    <GeoJSON
      data={data}
      pane="townsPane"
      style={(feature) => {
        if (shadingMode === "utility") {
          const label = normalizeUtilityLabel(
            feature?.properties?.utility_label || feature?.properties?.utility || "Unknown"
          );
          const mixed = parseMixedCompanies(label);
          if (mixed.length >= 2) {
            return {
              color: "rgba(0,0,0,0.25)",
              weight: 1,
              fillPattern: getPattern(mixed[0], mixed[1]),
              fillColor: undefined,
              fillOpacity: 0.9,
            };
          }
          return {
            color: "rgba(0,0,0,0.25)",
            weight: 1,
            fillPattern: null,
            fillColor: colorForUtility(label),
            fillOpacity: 0.55,
          };
        }
        const score = feature?.properties?.region_viability;
        return {
          color: "rgba(0,0,0,0.25)",
          weight: 1,
          fillPattern: null,
          fillColor: colorForScore(score),
          fillOpacity: 0.65,
        };
      }}
      onEachFeature={(feature, layer) => {
        const p = feature.properties || {};
        const html = `
          <div style="font-family: system-ui; font-size: 12px;">
            <div style="font-weight: 700; margin-bottom: 6px;">${p.town}</div>
            <div><b>Utility</b>: ${normalizeUtilityLabel(p.utility_label || p.utility || "")}</div>
            <div><b>AHJ score</b>: ${p.ahj_score}</div>
            <div><b>Permits</b>: ${p.permit_count} (solar: ${p.has_solar ? "yes" : "no"})</div>
            <div style="margin-top: 6px;"><b>Buildings counted</b>: ${p.building_count}</div>
            <div><b>Total area</b>: ${Math.round(p.total_area_sq_ft).toLocaleString()} sq ft</div>
            <div><b>Region viability</b>: ${p.region_viability ?? "n/a"}</div>
          </div>
        `;
        layer.bindPopup(html);
      }}
    />
  );
}

export default function App() {
  const [utilityGeojson, setUtilityGeojson] = useState(null);
  const [regions, setRegions] = useState(null);
  const [minBuildingArea, setMinBuildingArea] = useState(25000);
  const [showCommercial, setShowCommercial] = useState(true);
  const [showIndustrial, setShowIndustrial] = useState(true);
  const [minAhjScore, setMinAhjScore] = useState(1);
  const [utilityFilter, setUtilityFilter] = useState("");
  const [townFilter, setTownFilter] = useState("");
  const [topBuildings, setTopBuildings] = useState(null);
  const [shadingMode, setShadingMode] = useState("viability"); // viability | utility
  const [error, setError] = useState(null);
  const sidebarRef = useRef(null);

  // Prevent sidebar scroll from affecting map
  useEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebar) return;

    const handleWheel = (e) => {
      // Stop wheel events from propagating to map
      e.stopPropagation();
    };

    sidebar.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      sidebar.removeEventListener("wheel", handleWheel);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setError(null);
        const [uRes, rRes] = await Promise.all([
          fetch("/api/utility"),
          fetch(`/api/region_viability?min_building_area=${encodeURIComponent(minBuildingArea)}`),
        ]);
        if (!uRes.ok) throw new Error(`utility: ${uRes.status}`);
        if (!rRes.ok) throw new Error(`region_viability: ${rRes.status}`);
        const u = await uRes.json();
        const r = await rRes.json();
        if (!cancelled) {
          setUtilityGeojson(u);
          setRegions(r.regions);
        }
      } catch (e) {
        if (!cancelled) setError(String(e?.message || e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [minBuildingArea]);

  const regionByTownId = useMemo(() => {
    const m = new Map();
    (regions || []).forEach((r) => m.set(r.town_id, r));
    return m;
  }, [regions]);

  // Fetch top buildings (statewide, ignoring bbox) for the table.
  // Note: We don't filter by town in the API call because we need to search by town name,
  // not town_id. Client-side filtering handles this.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const params = new URLSearchParams();
        params.set("min_area", String(minBuildingArea || 0));
        params.set("limit", "5000"); // Increased limit to get more buildings for filtering
        if (minAhjScore > 1) params.set("min_ahj_score", String(minAhjScore));
        // If only one of commercial/industrial is on, filter by that class
        if (showCommercial && !showIndustrial) params.set("use_class", "commercial");
        if (!showCommercial && showIndustrial) params.set("use_class", "industrial");
        const res = await fetch(`/api/buildings?${params.toString()}`);
        if (!res.ok) throw new Error(`top buildings: ${res.status}`);
        const json = await res.json();
        if (!cancelled) setTopBuildings(json.features || []);
      } catch {
        // table is best-effort; don't surface as global error
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [minBuildingArea, minAhjScore, showCommercial, showIndustrial]);

  const styledGeojson = useMemo(() => {
    if (!utilityGeojson) return null;
    // Merge region stats into properties so popups/style are easy.
    const features = utilityGeojson.features.map((f) => {
      const townId = f?.properties?.town_id;
      const stats = regionByTownId.get(townId);
      return {
        ...f,
        properties: {
          ...f.properties,
          region_viability: stats?.region_viability ?? null,
          building_count: stats?.building_count ?? 0,
          total_area_sq_ft: stats?.total_area_sq_ft ?? 0,
          avg_area_sq_ft: stats?.avg_area_sq_ft ?? 0,
          ahj_score: stats?.ahj_score ?? 0,
          permit_count: stats?.permit_count ?? 0,
          has_solar: stats?.has_solar ?? false,
          has_battery: stats?.has_battery ?? false,
        },
      };
    });
    return { ...utilityGeojson, features };
  }, [utilityGeojson, regionByTownId]);

  const filteredRegions = useMemo(() => {
    return (regions || [])
      .filter((r) => {
        const ahjOk = (r.ahj_score || 0) >= (minAhjScore || 0);
        const utilText = (r.utility_label || r.utility || "").toLowerCase();
        const townText = (r.town || "").toLowerCase();
        const utilOk = utilityFilter ? utilText.includes(utilityFilter.toLowerCase()) : true;
        const townOk = townFilter ? townText.includes(townFilter.toLowerCase()) : true;
        return ahjOk && utilOk && townOk;
      })
      .slice()
      .sort((a, b) => (b.region_viability || 0) - (a.region_viability || 0));
  }, [regions, minAhjScore, utilityFilter, townFilter]);

  const filteredTopBuildings = useMemo(() => {
    return (topBuildings || [])
      .filter((f) => {
        const p = f.properties || {};
        const ahjOk = (p.ahj_score || 0) >= (minAhjScore || 0);
        const utilText = (p.utility_label || p.utility || "").toLowerCase();
        const townText = (p.town || "").toLowerCase();
        const utilOk = utilityFilter ? utilText.includes(utilityFilter.toLowerCase()) : true;
        const townOk = townFilter ? townText.includes(townFilter.toLowerCase()) : true;
        const cls = (p.use_class || "").toLowerCase();
        const classOk =
          (showCommercial && cls === "commercial") || (showIndustrial && cls === "industrial");
        return ahjOk && utilOk && townOk && classOk;
      })
      .slice()
      .sort((a, b) => (b.properties?.viability || 0) - (a.properties?.viability || 0));
  }, [topBuildings, minAhjScore, utilityFilter, townFilter, showCommercial, showIndustrial]);

  const utilityLegend = useMemo(() => {
    if (!utilityGeojson?.features) return [];
    const set = new Set();
    for (const f of utilityGeojson.features) {
      const label = normalizeUtilityLabel(
        f?.properties?.utility_label || f?.properties?.utility || "Unknown"
      );
      set.add(label);
    }
    return Array.from(set)
      .sort((a, b) => a.localeCompare(b))
      .map((label) => {
        const mixed = parseMixedCompanies(label);
        if (mixed.length >= 2) {
          return {
            label,
            color: colorForUtility(mixed[0]),
            isMixed: true,
            color2: colorForUtility(mixed[1]),
          };
        }
        return { label, color: colorForUtility(label), isMixed: false };
      });
  }, [utilityGeojson]);

  return (
    <div className="app">
      <div className="sidebar" ref={sidebarRef}>
        <h2>MA viability by town</h2>

        {error ? (
          <div style={{ marginTop: 12, color: "#b91c1c", fontSize: 12 }}>
            Error loading data: {error}
          </div>
        ) : null}

        <div className="legend">
          <div style={{ fontWeight: 600, marginBottom: 6 }}>Town shading</div>
          <div className="row" style={{ gap: 10, marginBottom: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="radio"
                name="shadingMode"
                checked={shadingMode === "viability"}
                onChange={() => setShadingMode("viability")}
              />
              <span>Viability</span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="radio"
                name="shadingMode"
                checked={shadingMode === "utility"}
                onChange={() => setShadingMode("utility")}
              />
              <span>Utility</span>
            </label>
          </div>

          {shadingMode === "viability" ? (
            <>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>Legend (region_viability)</div>
              {[
                ["≤ 0.5", "#e0f2fe"],
                ["0.5–1.5", "#93c5fd"],
                ["1.5–3.0", "#60a5fa"],
                ["3.0–6.0", "#2563eb"],
                ["> 6.0", "#1e3a8a"],
              ].map(([label, color]) => (
                <div className="row" key={label}>
                  <div className="swatch" style={{ background: color }} />
                  <div>{label}</div>
                </div>
              ))}
            </>
          ) : (
            <>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>Legend (utility)</div>
              <div style={{ maxHeight: 140, overflowY: "auto" }}>
                {utilityLegend.map((u) => {
                  const swatchStyle = u.isMixed
                    ? {
                        background: `repeating-linear-gradient(
                          45deg,
                          ${u.color} 0px,
                          ${u.color} 6px,
                          ${u.color2} 6px,
                          ${u.color2} 12px
                        )`,
                      }
                    : { background: u.color };
                  return (
                    <div className="row" key={u.label}>
                      <div className="swatch" style={swatchStyle} />
                      <div>{u.label}</div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          <div style={{ fontWeight: 600, marginTop: 12, marginBottom: 6 }}>Buildings</div>
          <div className="row" style={{ marginTop: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={showCommercial}
                onChange={(e) => setShowCommercial(e.target.checked)}
                style={{ accentColor: "#f97316" }}
              />
              <div>Commercial</div>
            </label>
          </div>
          <div className="row" style={{ marginTop: 6 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={showIndustrial}
                onChange={(e) => setShowIndustrial(e.target.checked)}
                style={{ accentColor: "#7c3aed" }}
              />
              <div>Industrial</div>
            </label>
          </div>

          <div style={{ marginTop: 16, fontWeight: 600, marginBottom: 4 }}>Filters (lists + buildings)</div>

          <label>Min building area counted (sq ft)</label>
          <input
            type="number"
            value={minBuildingArea}
            min={0}
            step={5000}
            onChange={(e) => setMinBuildingArea(Number(e.target.value || 0))}
          />

          <label style={{ marginTop: 10 }}>Min AHJ score</label>
          <input
            type="number"
            min={0}
            max={5}
            step={1}
            value={minAhjScore}
            onChange={(e) => setMinAhjScore(Number(e.target.value || 0))}
          />

          <label>Filter by utility</label>
          <input
            type="text"
            placeholder="e.g. Eversource"
            value={utilityFilter}
            onChange={(e) => setUtilityFilter(e.target.value)}
          />

          <label>Filter by town</label>
          <input
            type="text"
            placeholder="Town name"
            value={townFilter}
            onChange={(e) => setTownFilter(e.target.value)}
          />

          <div className="muted" style={{ marginTop: 8 }}>
            Toggle building classes using the legend above.
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 16, marginBottom: 4 }}>
            <div style={{ fontWeight: 600 }}>Top towns (by viability)</div>
            <button
              onClick={() => {
                const csvData = filteredRegions.map((r) => ({
                  town: r.town,
                  utility: normalizeUtilityLabel(r.utility_label || r.utility || ""),
                  ahj_score: r.ahj_score || 0,
                  permit_count: r.permit_count || 0,
                  has_solar: r.has_solar ? "yes" : "no",
                  has_battery: r.has_battery ? "yes" : "no",
                  building_count: r.building_count || 0,
                  total_area_sq_ft: Math.round(r.total_area_sq_ft || 0),
                  avg_area_sq_ft: Math.round(r.avg_area_sq_ft || 0),
                  region_viability: (r.region_viability || 0).toFixed(3),
                }));
                exportToCSV(csvData, `ma_towns_viability_${new Date().toISOString().split("T")[0]}.csv`);
              }}
              style={{
                fontSize: 11,
                padding: "4px 8px",
                cursor: "pointer",
                backgroundColor: "#2563eb",
                color: "white",
                border: "none",
                borderRadius: 4,
              }}
            >
              Export CSV
            </button>
          </div>
          <div style={{ maxHeight: 160, overflowY: "auto", fontSize: 11 }}>
            {filteredRegions.slice(0, 20).map((r) => (
              <div key={r.town_id} style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 4 }}>
                <span>{r.town}</span>
                <span>{(r.region_viability || 0).toFixed(3)}</span>
              </div>
            ))}
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 12, marginBottom: 4 }}>
            <div style={{ fontWeight: 600 }}>Top buildings (by viability)</div>
            <button
              onClick={() => {
                const csvData = filteredTopBuildings.map((f) => {
                  const p = f.properties || {};
                  return {
                    struct_id: p.struct_id || "",
                    town: p.town || "",
                    use_class: p.use_class || "",
                    use_desc: p.use_desc || "",
                    area_sq_ft: Math.round(p.area_sq_ft || 0),
                    viability: (p.viability || 0).toFixed(1),
                    ahj_score: p.ahj_score || 0,
                    utility: normalizeUtilityLabel(p.utility_label || p.utility || ""),
                    has_solar: p.has_solar ? "yes" : "no",
                    has_battery: p.has_battery ? "yes" : "no",
                    permit_count: p.permit_count || 0,
                  };
                });
                exportToCSV(csvData, `ma_buildings_viability_${new Date().toISOString().split("T")[0]}.csv`);
              }}
              style={{
                fontSize: 11,
                padding: "4px 8px",
                cursor: "pointer",
                backgroundColor: "#2563eb",
                color: "white",
                border: "none",
                borderRadius: 4,
              }}
            >
              Export CSV
            </button>
          </div>
          <div style={{ maxHeight: 160, overflowY: "auto", fontSize: 11 }}>
            {filteredTopBuildings.length === 0 ? (
              <div style={{ color: "#6b7280", fontStyle: "italic", padding: "8px 0" }}>
                {townFilter || utilityFilter || minAhjScore > 1
                  ? "No buildings match the current filters"
                  : "Loading buildings..."}
              </div>
            ) : (
              filteredTopBuildings.slice(0, 20).map((f, idx) => {
                const p = f.properties || {};
                return (
                  <div
                    key={p.struct_id || idx}
                    style={{ display: "flex", flexDirection: "column", marginBottom: 4 }}
                  >
                    <span>
                      {p.town} · {p.use_class} · {Math.round(p.area_sq_ft || 0).toLocaleString()} sq ft
                    </span>
                    <span style={{ color: "#4b5563" }}>
                      v={p.viability?.toFixed(1) || 0}/100 · {p.use_desc || ""}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      <MapContainer
        center={[42.25, -71.8]}
        zoom={8}
        minZoom={8}
        maxZoom={16}
        maxBounds={[[41.2, -73.5], [42.9, -69.8]]}
        maxBoundsViscosity={1.0}
        style={{ height: "100%", width: "100%" }}
      >
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />

        <UtilityTownsLayer data={styledGeojson} shadingMode={shadingMode} />

        <BuildingsLayer
          enabled={{ commercial: showCommercial, industrial: showIndustrial }}
          minArea={minBuildingArea}
          minAhjScore={minAhjScore}
          utilityFilter={utilityFilter}
          townFilter={townFilter}
        />
      </MapContainer>
    </div>
  );
}

