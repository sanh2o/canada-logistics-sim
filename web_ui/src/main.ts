import * as maplibregl from "maplibre-gl";
import type { ExpressionSpecification, MapGeoJSONFeature } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
// MapLibre 6 looks for its worker next to the bundle; have Vite bundle the worker (with its shared chunk) instead.
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "./styles.css";

import baseline from "../../config/scenarios/baseline.m1.json";
import { listParams, paramValue, withValue, type ParamEntry, type Scenario } from "../../core/scenario";
import { ratesFrom, unitDemand, type DemandRates } from "../../demand_model/baseline";
import { METHODS } from "./methods";
import { calibrate, calibrationScenario, COMPONENTS, COMPONENT_LABELS, evaluateFullCost, paramsFrom as fullParams, type Calibration, type Component, type FullCostSolution, type FullCostUnitInput } from "../../solvers/analytical/fullcost";
import { DELIVERY_MODES, type DeliveryMode, type SettlementClass } from "../../core/solver";
import type { SimUnitInput } from "../../core/network";
import { createLive, type LiveAssetSpec } from "./live";
import { createOffice } from "./office";
import { FLEET_LABELS } from "../../solvers/constructive/lastmile";
import type { DaDemand } from "../../core/lastmile";
import type { ProvinceAssets, ProvinceEntry, ProvincesManifest } from "../../core/provinces";

// ---------- state ----------
let scenario = baseline as unknown as Scenario;
let manifest: Manifest;
let provincesManifest: ProvincesManifest | null = null;
let selectedScope = "ALL"; // "ALL" or 2-letter province code (BC, AB, SK, ...)
const MILESTONE = 1;

interface ClassRow { cls: string; pop: number; dwell: number; land_km2: number; das: number }
interface LayerInfo { file: string; features: number; bytes: number }
interface Manifest {
  built: string;
  scenario_id: string;
  crs_analysis?: string;
  provinces_file?: string | null;
  region: { pop: number; dwell: number; land_km2: number; das: number; blocks: number; cds: number; fsas?: number;
            national_fsas?: number; bbox: [number, number, number, number] };
  by_class: ClassRow[];
  layers: Record<string, LayerInfo>;
  facility_counts: Record<string, number>;
  rail_operators: Record<string, number>;
  sources: Record<string, { url: string; layer?: string; dest: string; bytes: number; sha256: string; features?: number; fetched: string }>;
}

// ---------- palette (DESIGN_PREFERENCES.md) ----------
const C = { teal: "#1A6B6D", terra: "#C0553A", ochre: "#B58129", sage: "#4B7957", indigo: "#445B7E", slate: "#2A343B", ink2: "#4C5760", hair: "#B8B2A4" };
const CLASSES: Array<{ id: string; label: string; color: string }> = [
  { id: "large_urban", label: "Large urban (100k+)", color: C.indigo },
  { id: "medium_urban", label: "Medium urban (30k–100k)", color: C.teal },
  { id: "small_urban", label: "Small urban (1k–30k)", color: C.sage },
  { id: "rural_metro", label: "Rural, near a city", color: C.ochre },
  { id: "rural_remote", label: "Rural, remote", color: C.terra },
];
const RAMP = ["#F2EFE8", "#DCE6DF", "#AFCFCB", "#6FA7A5", "#2F7F80", "#1A6B6D", "#0E3E40"];

// ---------- metrics (computed in the map style from census counts + scenario rates) ----------
interface AreaCost { costYear: number; addresses: number; costPerAddressYear: number; costPerPiece: number; hoursDay: number;
  shareStops: number; shareLocal: number; shareStem: number; beyond: number;
  full: Record<Component, number>; fullTotal: number; avoidable: number; revenue: number; pieces: number }
const DIVERGING = ["#4B7957", "#A9C7AF", "#F2EFE8", "#F2DDC0", "#D99A6C", "#C0553A", "#6E2A1C"];
interface Metric { id: string; label: string; unit: string; provisional: boolean; log: number[] | null;
  expr?: (r: DemandRates) => ExpressionSpecification;
  state?: (c: AreaCost) => number;      // computed in JS by the cost model and pushed as feature-state "v"
  linear?: number[];                    // linear stops instead of log10 stops
  colors?: string[];                    // ramp colours (default RAMP)
  tick?: (v: number) => string }        // legend tick label for a stop
const AREA: ExpressionSpecification = ["max", ["get", "land_km2"], 0.0001];
const money = (v: number) => `${v < 0 ? "−" : ""}$${fmt(Math.abs(v))}`;
const METRICS: Metric[] = [
  { id: "net_avoidable_address", label: "Shortfall per address: avoidable cost minus revenue", unit: "CAD/address/yr (green: brings in more than it costs)", provisional: true,
    log: null, linear: [-200, -100, 0, 200, 600, 2000, 6000], colors: DIVERGING, tick: money, state: (c) => (c.avoidable - c.revenue) / c.addresses },
  { id: "full_cost_address", label: "Full cost per address per year", unit: "CAD/address/yr", provisional: true,
    log: [2.4, 2.55, 2.7, 2.9, 3.1, 3.4, 3.8], state: (c) => c.fullTotal / c.addresses },
  { id: "route_cost_address", label: "Last-mile route cost per address per year", unit: "CAD/address/yr", provisional: true,
    log: [1.5, 1.75, 2, 2.25, 2.5, 2.75, 3], state: (c) => c.costPerAddressYear },
  { id: "route_cost_piece", label: "Last-mile route cost per piece", unit: "CAD/piece", provisional: true,
    log: [-1.2, -0.95, -0.7, -0.45, -0.2, 0.05, 0.3], state: (c) => c.costPerPiece },
  { id: "stem_share", label: "Share of carrier time spent getting to the area", unit: "share of carrier hours", provisional: true,
    log: null, linear: [0, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5], state: (c) => c.shareStem },
  { id: "parcels_km2_week", label: "Parcels per km² per week", unit: "parcels/km²/wk", provisional: true, log: [-2, -1, 0, 1, 2, 3, 4],
    expr: (r) => ["/", ["*", ["get", "dwell"], r.parcelsPerAddressWeek], AREA] },
  { id: "dwell_km2", label: "Dwellings per km²", unit: "dwellings/km²", provisional: false, log: [-1, 0, 1, 2, 3, 4, 4.6],
    expr: () => ["/", ["get", "dwell"], AREA] },
  { id: "letters_week", label: "Letters per week (per area)", unit: "pieces/wk", provisional: true, log: [1, 1.5, 2, 2.5, 3, 3.5, 4],
    expr: (r) => ["*", ["get", "dwell"], r.lettersPerAddressWeek] },
  { id: "settlement", label: "Settlement class (Statistics Canada)", unit: "", provisional: false, log: null, expr: () => ["get", "cls"] },
];
let metric = METRICS.find((m) => m.id === (scenario.display as { choropleth_metric?: string })?.choropleth_metric) ?? METRICS[0];

// ---------- areas: dissemination areas or forward sortation areas (scenario parameter aggregation.display_unit) ----------
type Unit = "da" | "fsa";
const UNIT_PARAM = "aggregation.display_unit";
const UNITS: Array<{ id: Unit; label: string }> = [
  { id: "da", label: "Dissemination areas (census)" },
  { id: "fsa", label: "Forward sortation areas (postal code, first 3 characters)" },
];
const FILL_LAYERS = ["da-fill", "fsa-fill"];
const HOVER_LAYERS = ["da-fill", "fsa-fill", "national-fsa-fill"];
const hasFsa = () => !!manifest?.layers.fsa?.features;
const hasNationalFsa = () => !!manifest?.layers.national_fsa?.features;
const unit = (): Unit => (paramValue<Unit>(scenario, UNIT_PARAM) === "fsa" && hasFsa() ? "fsa" : "da");

function activeProvince(): ProvinceEntry | null {
  if (!provincesManifest) return null;
  if (selectedScope === "ALL") return null;
  return provincesManifest.provinces.find((p) => p.code === selectedScope) ?? null;
}

function defaultFullProvince(): ProvinceEntry | null {
  return provincesManifest?.provinces.find((p) => p.status === "full" && p.assets) ?? null;
}

const NATIONAL_LIVE_ASSETS: LiveAssetSpec = {
  sim_network: "data/national/sim_network.json",
  sim_blocks: "data/national/sim_blocks.json",
  sim_units: "data/national/sim_units.json",
  isNational: true,
};

function activeProvinceAssets(): ProvinceAssets | null {
  if (selectedScope === "ALL") return defaultFullProvince()?.assets ?? null;
  const p = activeProvince();
  return p?.status === "full" ? (p.assets ?? null) : null;
}

function activeLiveAssets(): LiveAssetSpec | null {
  if (selectedScope === "ALL") return NATIONAL_LIVE_ASSETS;
  const p = activeProvince();
  if (p?.status === "full" && p.assets) {
    return { sim_network: p.assets.sim_network, sim_blocks: p.assets.sim_blocks, isNational: false };
  }
  return NATIONAL_LIVE_ASSETS;
}

function activeLiveLabel(): string {
  if (selectedScope === "ALL") return "All Canada · 21 plants";
  const p = activeProvince();
  if (p?.status === "full") return `${p.name} · street detail`;
  return `${p?.name ?? selectedScope} · Pan-Canada backbone`;
}

function activeProvinceLabel(): string {
  if (selectedScope === "ALL") return defaultFullProvince()?.name ?? "British Columbia";
  return activeProvince()?.name ?? selectedScope;
}

function fillColor(m: Metric, r: DemandRates): ExpressionSpecification {
  if (m.state) {
    const v: ExpressionSpecification = ["to-number", ["coalesce", ["feature-state", "v"], 0]];
    const ramp = m.linear ? ["interpolate", ["linear"], v, ...m.linear.flatMap((x, i) => [x, (m.colors ?? RAMP)[i]])]
      : ["interpolate", ["linear"], ["log10", ["max", v, 1e-4]], ...m.log!.flatMap((x, i) => [x, RAMP[i]])];
    return ["case", ["!=", ["typeof", ["feature-state", "v"]], "number"], "#cfcac2", ramp] as unknown as ExpressionSpecification;
  }
  if (!m.log) {
    return ["match", ["get", "cls"], ...CLASSES.flatMap((c) => [c.id, c.color]), "#cccccc"] as unknown as ExpressionSpecification;
  }
  const stops = m.log.flatMap((v, i) => [v, RAMP[i]]);
  return ["interpolate", ["linear"], ["log10", ["max", m.expr!(r), 1e-4]], ...stops] as ExpressionSpecification;
}

// ---------- formatting ----------
const nf = new Intl.NumberFormat("en-CA");
const fmt = (x: number, d = 0) => (Math.abs(x) >= 1e6 ? `${(x / 1e6).toFixed(2)} M` : nf.format(Number(x.toFixed(d))));
const fmtSig = (x: number) => (x >= 100 ? nf.format(Math.round(x)) : x >= 1 ? x.toFixed(1) : x >= 0.01 ? x.toFixed(2) : x.toExponential(1));
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const $ = (id: string) => document.getElementById(id)!;

// ---------- map ----------
maplibregl.setWorkerUrl(maplibreWorkerUrl);
const startedWithView = /^#\d/.test(location.hash); // a shared link carries its own view; otherwise frame the region
const map = new maplibregl.Map({
  container: "map",
  style: "https://tiles.openfreemap.org/styles/positron",
  center: [-96.5, 56.5],
  zoom: 3.1,
  minZoom: 2.3,
  maxZoom: 15,
  attributionControl: { compact: true },
  hash: true,
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: false }), "top-right");
map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-right");
(window as unknown as { __clsMap: maplibregl.Map }).__clsMap = map; // for the headless browser checks
const live = createLive({ map, scenario: () => scenario, units: () => simUnits(), daFsa: () => daFsa, unit: () => unit(),
  assets: activeLiveAssets, provinceLabel: activeLiveLabel, onOffice: (id) => office.open(id) });
const office = createOffice({ map, scenario: () => scenario, demand: officeDemand, continuum: officeContinuum,
  assets: activeProvinceAssets, provinceLabel: activeProvinceLabel,
  renderControls: (el) => renderSliders(el, findParams(OFFICE_SLIDERS), false, () => office.rebuild()) });

interface LayerToggle { id: string; label: string; layers: string[]; on: boolean; countKey?: string }
const TOGGLES: LayerToggle[] = [
  { id: "national_fsa", label: "National FSAs (all Canada)", layers: ["national-fsa-fill", "national-fsa-line", "national-fsa-selected"], on: true, countKey: "national_fsa" },
  { id: "demand_da", label: "Demand by area (full detail)", layers: ["da-fill", "da-line", "fsa-fill", "fsa-line", "fsa-label"], on: true, countKey: "unit" },
  { id: "demand_heat", label: "Homes heatmap (dissemination blocks)", layers: ["db-heat"], on: false, countKey: "db" },
  { id: "roads_major", label: "Major roads", layers: ["roads-casing", "roads"], on: true, countKey: "roads" },
  { id: "rail", label: "Main-line rail (CN, CPKC, other)", layers: ["rail"], on: true, countKey: "rail" },
  { id: "ferries", label: "Ferry routes", layers: ["ferries"], on: true, countKey: "ferries" },
  { id: "facilities", label: "Postal and rail-freight sites", layers: ["fac"], on: true, countKey: "facilities" },
  { id: "boundaries", label: "Census divisions", layers: ["cd-line"], on: true, countKey: "cd" },
];
const layersOn = new Set((scenario.display as { layers_on?: string[] })?.layers_on ?? []);
TOGGLES.forEach((t) => (t.on = layersOn.size ? layersOn.has(t.id) || t.id === "boundaries" || t.id === "national_fsa" : t.on));

async function init() {
  const [mRes, pRes] = await Promise.all([
    fetch(`${import.meta.env.BASE_URL}data/manifest.json`),
    fetch(`${import.meta.env.BASE_URL}data/provinces.json`).catch(() => null),
  ]);
  manifest = await mRes.json();
  if (pRes && pRes.ok) provincesManifest = await pRes.json();

  const qInit = new URLSearchParams(location.search);
  const reqProv = qInit.get("province")?.toUpperCase();
  if (reqProv && provincesManifest?.provinces.some((p) => p.code === reqProv)) selectedScope = reqProv;
  else if (qInit.get("office")) selectedScope = defaultFullProvince()?.code ?? "BC";

  renderScope();
  renderStats();
  renderCliff();
  renderUnitSelect();
  renderMetricSelect();
  renderControls();
  renderCostControls();
  renderLiveControls();
  live.syncProvince();
  $("live-start").onclick = () => void live.start();
  renderSourcesFoot();
  renderDrawer();

  await new Promise<void>((res) => (map.loaded() ? res() : map.once("load", () => res())));
  if (!startedWithView) {
    fitScopeBounds(selectedScope, 0);
  }
  const src = (id: string) => ({ type: "geojson" as const, data: `${import.meta.env.BASE_URL}data/${manifest.layers[id].file}` });
  if (hasNationalFsa()) {
    map.addSource("national-fsa", { ...src("national_fsa"), promoteId: "cfsauid" });
  }
  map.addSource("da", { ...src("da"), promoteId: "dauid" });
  map.addSource("db", src("db"));
  map.addSource("cd", src("cd"));
  map.addSource("roads", src("roads"));
  map.addSource("rail", src("rail"));
  map.addSource("ferries", src("ferries"));
  map.addSource("facilities", src("facilities"));
  if (hasFsa()) {
    map.addSource("fsa", { ...src("fsa"), promoteId: "cfsauid" });
    map.addSource("fsa_label", src("fsa_label"));
  }

  const firstSymbol = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  const r = ratesFrom(scenario);
  if (hasNationalFsa()) {
    map.addLayer({ id: "national-fsa-fill", type: "fill", source: "national-fsa",
      paint: {
        "fill-color": ["case", ["==", ["get", "rural"], true], "#DFD5C0", "#C4D5D3"],
        "fill-opacity": ["case", ["boolean", ["feature-state", "hover"], false], 0.85, 0.55],
      } }, firstSymbol);
    map.addLayer({ id: "national-fsa-line", type: "line", source: "national-fsa",
      paint: {
        "line-color": "#6E7980",
        "line-opacity": 0.48,
        "line-width": ["interpolate", ["linear"], ["zoom"], 3, 0.35, 7, 0.75, 11, 1.2],
      } }, firstSymbol);
    map.addLayer({ id: "national-fsa-selected", type: "line", source: "national-fsa",
      filter: ["==", ["get", "prov"], ""],
      paint: { "line-color": C.teal, "line-opacity": 0.9, "line-width": ["interpolate", ["linear"], ["zoom"], 3, 1.1, 8, 2.0] } }, firstSymbol);
  }
  map.addLayer({ id: "da-fill", type: "fill", source: "da",
    paint: { "fill-color": fillColor(metric, r),
      "fill-opacity": ["case", ["boolean", ["feature-state", "hover"], false], 0.92, 0.72] } }, firstSymbol);
  map.addLayer({ id: "da-line", type: "line", source: "da", minzoom: 8,
    paint: { "line-color": "#FFFFFF", "line-opacity": 0.5, "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.2, 12, 0.8] } }, firstSymbol);
  if (hasFsa()) {
    map.addLayer({ id: "fsa-fill", type: "fill", source: "fsa",
      paint: { "fill-color": fillColor(metric, r),
        "fill-opacity": ["case", ["boolean", ["feature-state", "hover"], false], 0.92, 0.72] } }, firstSymbol);
    map.addLayer({ id: "fsa-line", type: "line", source: "fsa",
      paint: { "line-color": "#FFFFFF", "line-opacity": 0.85, "line-width": ["interpolate", ["linear"], ["zoom"], 5, 0.4, 10, 1.4] } }, firstSymbol);
  }
  map.addLayer({ id: "db-heat", type: "heatmap", source: "db", maxzoom: 13,
    paint: {
      "heatmap-weight": ["interpolate", ["linear"], ["get", "d"], 0, 0, 300, 1],
      "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 4, 0.6, 12, 2.5],
      "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 4, 4, 9, 14, 13, 28],
      "heatmap-opacity": 0.8,
      "heatmap-color": ["interpolate", ["linear"], ["heatmap-density"], 0, "rgba(242,239,232,0)", 0.15, "#F2E7CF", 0.35, "#E3B867",
        0.6, "#C0553A", 0.85, "#8E2F1F", 1, "#4A1810"],
    } }, firstSymbol);
  map.addLayer({ id: "cd-line", type: "line", source: "cd",
    paint: { "line-color": C.slate, "line-width": ["interpolate", ["linear"], ["zoom"], 5, 0.8, 10, 1.6], "line-opacity": 0.55, "line-dasharray": [3, 2] } });
  const roadW: ExpressionSpecification = ["match", ["get", "highway"], "motorway", 2.4, "trunk", 2.0, "primary", 1.4, 0.9];
  map.addLayer({ id: "roads-casing", type: "line", source: "roads", layout: { "line-join": "round", "line-cap": "round" },
    filter: ["any", ["in", ["get", "highway"], ["literal", ["motorway", "trunk", "primary"]]], [">=", ["zoom"], 8]],
    paint: { "line-color": "#F2EFE8", "line-width": ["interpolate", ["linear"], ["zoom"], 5, ["*", roadW, 1.1], 12, ["*", roadW, 2.8]] } });
  map.addLayer({ id: "roads", type: "line", source: "roads", layout: { "line-join": "round", "line-cap": "round" },
    filter: ["any", ["in", ["get", "highway"], ["literal", ["motorway", "trunk", "primary"]]], [">=", ["zoom"], 8]],
    paint: { "line-color": ["match", ["get", "highway"], "motorway", C.slate, "trunk", "#3C474F", "primary", C.ink2, "#7A848B"],
      "line-width": ["interpolate", ["linear"], ["zoom"], 5, ["*", roadW, 0.6], 12, ["*", roadW, 1.8]] } });
  map.addLayer({ id: "rail", type: "line", source: "rail",
    paint: { "line-color": ["match", ["get", "op"], "CN", C.terra, "CPKC", C.indigo, "#8B8576"],
      "line-width": ["interpolate", ["linear"], ["zoom"], 5, 1.2, 12, 3], "line-dasharray": [2, 1] } });
  map.addLayer({ id: "ferries", type: "line", source: "ferries",
    paint: { "line-color": C.teal, "line-width": ["interpolate", ["linear"], ["zoom"], 5, 1, 12, 2.4], "line-dasharray": [1, 1.6] } });
  map.addLayer({ id: "fac", type: "circle", source: "facilities",
    filter: ["any", ["!", ["in", ["get", "kind"], ["literal", ["post_box", "community_mailbox"]]]],
      ["all", ["==", ["get", "kind"], "community_mailbox"], [">=", ["zoom"], 12]], [">=", ["zoom"], 13]],
    paint: {
      "circle-color": ["match", ["get", "kind"], "processing_plant", C.slate, "processing_plant_minor", C.slate,
        "depot", C.terra, "deposit_centre", C.terra, "unconfirmed", "#9AA3A9",
        "post_office", C.sage, "post_depot", "#B88A7C", "parcel_locker", C.ochre,
        "rail_yard", C.indigo, "intermodal", C.indigo, "ferry_terminal", C.teal, "post_box", "#9AA3A9",
        "community_mailbox", "#8A611C", "#5F6A72"],
      "circle-radius": ["interpolate", ["linear"], ["zoom"],
        5, ["match", ["get", "kind"], "processing_plant", 7, "processing_plant_minor", 5, "depot", 4, "deposit_centre", 4, "intermodal", 4, 2.2],
        12, ["match", ["get", "kind"], "processing_plant", 13, "processing_plant_minor", 10, 7]],
      "circle-stroke-color": ["match", ["get", "kind"], "processing_plant", C.ochre, "processing_plant_minor", C.ochre, "#F2EFE8"],
      "circle-stroke-width": ["match", ["get", "kind"], "processing_plant", 3, "processing_plant_minor", 2, 1],
    } });
  if (hasFsa()) {
    map.addLayer({ id: "fsa-label", type: "symbol", source: "fsa_label", minzoom: 7,
      layout: { "text-field": ["get", "cfsauid"], "text-font": ["Noto Sans Bold"],
        "text-size": ["interpolate", ["linear"], ["zoom"], 7, 10, 12, 14] },
      paint: { "text-color": C.slate, "text-halo-color": "#F2EFE8", "text-halo-width": 1.4 } });
  }

  applyToggles();
  applyScopeStyle();
  renderLegend();
  wireInteractions();
  await loadCostUnits();
  recompute();
  $("loading").classList.add("done");
  const q = new URLSearchParams(location.search);
  if (q.has("live")) void live.start();
  if (q.get("office")) void office.open(q.get("office")!);
}

// ---------- Pan-Canada province / scope switcher ----------
function fitScopeBounds(scope: string, duration = 700) {
  if (!map.loaded()) return;
  if (scope === "ALL") {
    // Frame coast-to-coast-to-coast Canada (clipping top at 72°N so southern/mid Canada + Yukon/NWT/Nunavut fill the view)
    const b = provincesManifest?.canada_bbox ?? [-141.0, 41.7, -52.6, 83.1];
    map.fitBounds([[b[0], b[1]], [b[2], Math.min(b[3], 72.5)]], { padding: 24, duration });
    return;
  }
  const p = provincesManifest?.provinces.find((x) => x.code === scope);
  if (p) {
    const b = p.status === "full" && p.detail_bbox ? p.detail_bbox : p.bbox;
    map.fitBounds(b, { padding: 28, duration });
  } else {
    map.fitBounds(manifest.region.bbox, { padding: 24, duration });
  }
}

function applyScopeStyle() {
  if (!map.getLayer("national-fsa-fill")) return;
  if (selectedScope === "ALL") {
    map.setPaintProperty("national-fsa-fill", "fill-opacity", ["case", ["boolean", ["feature-state", "hover"], false], 0.85, 0.55]);
    map.setFilter("national-fsa-selected", ["==", ["get", "prov"], ""]);
  } else {
    map.setPaintProperty("national-fsa-fill", "fill-opacity", [
      "case",
      ["boolean", ["feature-state", "hover"], false], 0.88,
      ["==", ["get", "prov"], selectedScope], 0.68,
      0.22,
    ]);
    map.setFilter("national-fsa-selected", ["==", ["get", "prov"], selectedScope]);
  }
}

function selectScope(scope: string) {
  selectedScope = scope;
  renderScope();
  applyScopeStyle();
  fitScopeBounds(scope, 700);
  live.syncProvince();
}

function renderScope() {
  const sec = $("scope-section");
  if (!provincesManifest) { sec.hidden = true; return; }
  sec.hidden = false;
  const fullProvs = provincesManifest.provinces.filter((p) => p.status === "full");
  const totalFsas = provincesManifest.national_fsa_count;
  const pillsEl = $("scope-pills");
  pillsEl.innerHTML =
    `<button type="button" class="scope-pill all ${selectedScope === "ALL" ? "on" : ""}" data-scope="ALL">` +
    `<span>All Canada (${fmt(totalFsas)} FSAs)</span><span class="pill-meta">${provincesManifest.provinces.length} prov/terr · ${fullProvs.length} full</span></button>` +
    provincesManifest.provinces.map((p) =>
      `<button type="button" class="scope-pill ${selectedScope === p.code ? "on" : ""}" data-scope="${esc(p.code)}" title="${esc(p.name)} (${p.fsas} FSAs · ${p.status === "full" ? "full detail" : "strategic FSA"})">` +
      `${p.status === "full" ? `<i class="pill-dot" aria-hidden="true"></i>` : ""}${esc(p.code)}</button>`
    ).join("");
  pillsEl.querySelectorAll<HTMLButtonElement>("button[data-scope]").forEach((b) => {
    b.onclick = () => selectScope(b.dataset.scope!);
  });

  const stEl = $("scope-status");
  const eyebrow = $("story-eyebrow");
  if (selectedScope === "ALL") {
    eyebrow.textContent = `Pan-Canada (${fmt(totalFsas)} FSAs) · ${fullProvs.map((p) => p.code).join(", ")} full detail`;
    stEl.innerHTML = `<div class="st-head"><span class="st-name">All Canada (13 provinces &amp; territories)</span><span class="badge measured">${fmt(totalFsas)} FSAs</span></div>
      <div>Pan-Canada FSA layer &amp; coast-to-coast live flows active (21 plants, 1,643 FSAs). Full DA/block cost, subsidy &amp; street-level last-mile detail loaded for <strong>${esc(fullProvs.map((p) => p.name).join(", "))}</strong>; click any province to zoom.</div>`;
  } else {
    const p = activeProvince()!;
    const isFull = p.status === "full";
    eyebrow.textContent = `${p.name} · ${isFull ? "Full DA/block & street detail" : "National FSA strategic layer"}`;
    const metaParts = [`${fmt(p.fsas)} FSAs (${fmt(p.rural_fsas)} rural)`, `${fmt(p.land_km2)} km²`];
    if (p.das) metaParts.push(`${fmt(p.das)} DAs`);
    if (p.dwell) metaParts.push(`${fmt(p.dwell)} dwellings`);
    const bcFallback = !isFull && fullProvs.length
      ? `<button type="button" class="ghost st-act" id="scope-jump-full">Zoom to ${esc(fullProvs[0].name)} full detail</button>` : "";
    stEl.innerHTML = `<div class="st-head"><span class="st-name">${esc(p.name)} (${esc(p.code)})</span>` +
      `<span class="badge ${isFull ? "measured" : "assumed"}">${isFull ? "Full detail" : "Strategic FSA"}</span></div>` +
      `<div>${esc(p.status_note)}</div>` +
      `<div class="st-meta">${metaParts.join(" · ")}</div>${bcFallback}`;
    const jump = document.getElementById("scope-jump-full");
    if (jump && fullProvs.length) jump.onclick = () => selectScope(fullProvs[0].code);
  }
}

// ---------- interactions ----------
let hoverId: string | number | undefined;
let hoverSrc = "da";
function wireInteractions() {
  for (const layer of HOVER_LAYERS.filter((l) => map.getLayer(l))) {
    const source = layer.replace("-fill", "");
    map.on("mousemove", layer, (e) => {
      const f = e.features?.[0];
      if (!f) return;
      if (hoverId !== undefined) map.setFeatureState({ source: hoverSrc, id: hoverId }, { hover: false });
      hoverId = f.id;
      hoverSrc = source;
      if (hoverId !== undefined) map.setFeatureState({ source, id: hoverId }, { hover: true });
      map.getCanvas().style.cursor = "pointer";
    });
    map.on("mouseleave", layer, () => {
      if (hoverId !== undefined) map.setFeatureState({ source: hoverSrc, id: hoverId }, { hover: false });
      hoverId = undefined;
      map.getCanvas().style.cursor = "";
    });
  }
  map.on("click", (e) => {
    if (office.handleClick(e)) return;
    if (live.handleClick(e)) return;
    const hits = map.queryRenderedFeatures(e.point, { layers: ["fac", "ferries", "rail", "roads", "fsa-fill", "da-fill", "national-fsa-fill"].filter((l) => map.getLayer(l) && map.getLayoutProperty(l, "visibility") !== "none") });
    const f = hits[0];
    if (!f) return;
    const pop = new maplibregl.Popup({ maxWidth: "320px" }).setLngLat(e.lngLat).setHTML(popupHtml(f)).addTo(map);
    if (f.layer.id === "fac" && f.geometry.type === "Point" && OFFICE_KINDS.has(String(f.properties.kind))) {
      const [lon, lat] = f.geometry.coordinates;
      office.officeAt(lon, lat).then((id) => {
        if (!id) return;
        const b = document.createElement("button");
        b.className = "pop-btn";
        b.textContent = "Simulate this office's last mile";
        b.onclick = () => { pop.remove(); office.open(id); };
        pop.getElement().querySelector(".pop")?.appendChild(b);
      });
    }
  });
  for (const l of ["fac", "ferries", "rail"]) {
    map.on("mouseenter", l, () => (map.getCanvas().style.cursor = "pointer"));
    map.on("mouseleave", l, () => (map.getCanvas().style.cursor = ""));
  }
}

function costRowsHtml(c: AreaCost | undefined, row: (k: string, v: unknown, cls?: string) => string): string {
  if (!c) return "";
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const per = (v: number) => money(v / c.addresses);
  return row("Full cost per address per year", per(c.fullTotal), "prov") +
    COMPONENTS.map((k) => row(`  ${COMPONENT_LABELS[k].replace(/ \(.*\)/, "")}`, per(c.full[k]), "prov")).join("") +
    row("Revenue per address per year", per(c.revenue), "prov") + row("Avoidable cost minus revenue", per(c.avoidable - c.revenue), "prov") +
    row("Route cost per piece", `$${c.costPerPiece.toFixed(2)}`, "prov") +
    row("Carrier hours per delivery day", fmtSig(c.hoursDay), "prov") +
    row("Time: stops · between stops · to and from base", `${pct(c.shareStops)} · ${pct(c.shareLocal)} · ${pct(c.shareStem)}`, "prov") +
    (c.beyond ? row("Too far for a day trip", c.beyond === 1 ? "yes" : `${c.beyond} areas`, "prov") : "");
}

function popupHtml(f: MapGeoJSONFeature): string {
  const p = f.properties as Record<string, string | number | null>;
  const row = (k: string, v: unknown, cls = "") => `<tr><td>${esc(k)}</td><td class="${cls}">${esc(v)}</td></tr>`;
  if (f.layer.id === "da-fill") {
    const d = unitDemand({ dwell: Number(p.dwell), land_km2: Number(p.land_km2) }, ratesFrom(scenario));
    const cls = CLASSES.find((c) => c.id === p.cls)?.label ?? p.cls;
    return `<div class="pop"><h4>Dissemination area ${esc(p.dauid)}</h4><div class="name">${esc(p.csd_name ?? "")}</div><table>
      ${row("Settlement class", cls)}${row("Population (2021)", fmt(Number(p.pop)))}${row("Private dwellings", fmt(Number(p.dwell)))}
      ${row("Land area", `${fmtSig(Number(p.land_km2))} km²`)}${row("Dwellings per km²", fmtSig(d.dwell_km2))}
      ${row("Letters per week", fmt(d.letters_week), "prov")}${row("Parcels per week", fmt(d.parcels_week), "prov")}
      ${row("Parcels per km² per week", fmtSig(d.parcels_km2_week), "prov")}
      ${p.base_name ? row("Delivery base (nearest)", `${p.base_name} · ${fmtSig(Number(p.base_km))} km straight line`) : ""}
      ${p.po_name ? row("Nearest post office", `${p.po_name} · ${fmtSig(Number(p.po_km))} km`) : ""}
      ${costRowsHtml(daCost.get(String(p.dauid)), row)}</table>
      <div class="foot">Counts: 2021 Census via DataBC. Amber values: Canada Post national average rates × dwellings, and the cost model (Canada Post 2023 accounts plus assumptions; see Assumptions &amp; Methods).</div></div>`;
  }
  if (f.layer.id === "fsa-fill") {
    const d = unitDemand({ dwell: Number(p.dwell), land_km2: Number(p.land_km2) }, ratesFrom(scenario));
    const cls = CLASSES.find((c) => c.id === p.cls)?.label ?? p.cls;
    const rural = String(p.rural) === "true";
    const part = Number(p.in_region_pct) < 100;
    return `<div class="pop"><h4>Forward sortation area ${esc(p.cfsauid)}</h4><div class="name">${rural ? "Rural FSA (0 as second character)" : "Urban FSA"}</div><table>
      ${row("Mostly", cls)}${row("Population (2021)", fmt(Number(p.pop)))}${row("Private dwellings", fmt(Number(p.dwell)))}
      ${row("Land area", `${fmtSig(Number(p.land_km2))} km²`)}${row("Dwellings per km²", fmtSig(d.dwell_km2))}
      ${row("Dissemination blocks", fmt(Number(p.blocks)))}${p.plant ? row("Processing plant", p.plant) : ""}
      ${p.remote_northern ? row("Remote or northern postal codes", p.remote_northern === "all" ? "all of it" : "some") : ""}
      ${row("Letters per week", fmt(d.letters_week), "prov")}${row("Parcels per week", fmt(d.parcels_week), "prov")}
      ${row("Parcels per km² per week", fmtSig(d.parcels_km2_week), "prov")}${costRowsHtml(fsaCost.get(String(p.cfsauid)), row)}</table>
      <div class="foot">${part ? `Only the ${esc(p.in_region_pct)}% of this FSA inside the region is shown and counted. ` : ""}Boundary: Statistics Canada 2021 FSA file, which approximates Canada Post's areas. Plant: Canada Post's processing-facilities table. Counts: 2021 Census blocks inside it. Amber values: Canada Post national average rates × dwellings.</div></div>`;
  }
  if (f.layer.id === "national-fsa-fill") {
    const provCode = String(p.prov ?? "");
    const provEntry = provincesManifest?.provinces.find((x) => x.code === provCode);
    const rural = String(p.rural) === "true";
    const isFull = p.detail === "full";
    return `<div class="pop"><h4>Forward sortation area ${esc(p.cfsauid)}</h4>
      <div class="name">${esc(provEntry?.name ?? provCode)} · ${rural ? "Rural FSA (0 as second character)" : "Urban FSA"}</div><table>
      ${row("Province / territory", `${provEntry?.name ?? provCode} (${provCode})`)}
      ${row("Land area", `${fmtSig(Number(p.land_km2 ?? 0))} km²`)}
      ${p.plant ? row("Processing plant", p.plant) : ""}
      ${p.remote_northern ? row("Remote or northern postal codes", p.remote_northern === "all" ? "all of it" : "some") : ""}
      ${typeof p.pop === "number" ? row("Population (2021)", fmt(p.pop)) : ""}
      ${typeof p.dwell === "number" ? row("Private dwellings", fmt(p.dwell)) : ""}
      ${row("Detail status", isFull ? "Full DA/block detail loaded" : "National FSA strategic layer")}</table>
      <div class="foot">${isFull ? "Full DA/block & last-mile detail is loaded for this area." : "National FSA layer loaded; awaiting StatCan 2021 DA/DB/GAF browser pack for street-level, cost &amp; live-flow detail in this province."} Boundary: Statistics Canada 2021 Cartographic FSA file (EPSG:3347).</div></div>`;
  }
  if (f.layer.id === "fac") {
    const kinds: Record<string, string> = { processing_plant: "Canada Post processing plant", processing_plant_minor: "Canada Post mail processing plant (smaller)",
      depot: "Canada Post depot", deposit_centre: "Canada Post commercial deposit centre", unconfirmed: "Canada Post site (role unconfirmed)",
      post_office: "Post office", parcel_locker: "Parcel locker", post_depot: "Depot (other operator in OSM)",
      post_box: "Post box", community_mailbox: "Community mailbox", rail_yard: "Rail yard", intermodal: "Intermodal / freight terminal", ferry_terminal: "Ferry terminal", named_site: "Named logistics site" };
    return `<div class="pop"><h4>${esc(kinds[String(p.kind)] ?? p.kind)}</h4><div class="name">${esc(p.name ?? "(unnamed)")}</div><table>
      ${p.operator ? row("Operator", p.operator) : ""}${p.city ? row("Place", p.city) : ""}${p.status ? row("Evidence", p.status) : ""}
      ${p.geocode ? row("Location", String(p.geocode).replace(/^Nominatim, /, "")) : ""}</table>
      <div class="foot">${esc(p.src)} ${p.source ? `· <a style="color:#9FD0CE" target="_blank" rel="noopener" href="${esc(p.source)}">source</a>` : ""} ${p.osm ? `· <a style="color:#9FD0CE" target="_blank" rel="noopener" href="https://www.openstreetmap.org/${String(p.osm).startsWith("n") ? "node" : "way"}/${String(p.osm).slice(1)}">${esc(p.osm)}</a>` : ""}</div></div>`;
  }
  if (f.layer.id === "rail") {
    const opName = p.op === "CPKC" ? "CPKC (NRCan: Canadian Pacific)" : (p.operator ?? p.op);
    return `<div class="pop"><h4>${p.barge ? "Rail barge route" : "Main-line rail"}</h4><div class="name">${esc(p.subdivision ? `${p.subdivision} Subdivision` : "")}</div>
      <table>${row("Operator", opName)}${row("Use", p.usage ?? "")}</table>
      <div class="foot">NRCan National Railway Network, Open Government Licence – Canada</div></div>`;
  }
  if (f.layer.id === "ferries") {
    return `<div class="pop"><h4>Ferry route</h4><div class="name">${esc(p.name ?? "")}</div><table>${row("Operator", p.operator ?? "")}${row("Duration (OSM)", p.duration ?? "not tagged")}</table>
      <div class="foot">OpenStreetMap, ODbL</div></div>`;
  }
  return `<div class="pop"><h4>${esc(p.highway)} road</h4><div class="name">${esc(p.ref ?? "")} ${esc(p.name ?? "")}</div><table>${row("Posted limit (OSM)", p.maxspeed ?? "not tagged")}</table>
    <div class="foot">OpenStreetMap, ODbL</div></div>`;
}


// ---------- cost model (solvers/analytical: continuum route + full cost), run in the browser on every change ----------
interface CostRow { id: string; cls: SettlementClass; dwell: number; land_km2: number; settled_km2: number; base_km: number; fsa: string | null;
  po_id: string | null; po_cls: SettlementClass | null; base_id: string | null; base_plant_km: number }
let costRows: CostRow[] = [];
let costSol: FullCostSolution | null = null;
let costMs = 0;
let calKey = "";
let cal: Calibration | null = null;
const daCost = new Map<string, AreaCost>();
const fsaCost = new Map<string, AreaCost>();
const COST_SLIDERS = ["policy.delivery_days_per_week", "policy.door_to_cmb_conversion", "costing.post_office_cost_rural_cad_year",
  "costing.labour_loading", "costing.circuity_factor"];
const MODE_LABELS: Record<DeliveryMode, string> = { door: "Door to door", centralized_building: "Apartment lobby",
  community_mailbox: "Community mailbox", delivery_facility: "Post office box", rural_mailbox: "Rural mailbox" };
const COMP_COLORS: Record<Component, string> = { route: C.terra, delivery_other: "#D99A6C", truck: C.ochre, post_office: C.indigo,
  processing: C.teal, overhead: "#9AA3A9" };

async function loadCostUnits() {
  const gj = await (await fetch(`${import.meta.env.BASE_URL}data/${manifest.layers.da.file}`)).json();
  costRows = gj.features.map((f: { properties: Record<string, unknown> }) => f.properties)
    .filter((p: Record<string, unknown>) => typeof p.base_km === "number")
    .map((p: Record<string, unknown>) => ({ id: String(p.dauid), cls: p.cls as SettlementClass, dwell: Number(p.dwell), land_km2: Number(p.land_km2),
      settled_km2: Number(p.settled_km2 ?? 0), base_km: Number(p.base_km), fsa: (p.fsa as string) ?? null,
      po_id: (p.po_id as string) ?? null, po_cls: (p.po_cls as SettlementClass) ?? null, base_id: (p.base_id as string) ?? null,
      base_plant_km: Number(p.base_plant_km ?? 0) }));
}

function costInputs(s: Scenario): FullCostUnitInput[] {
  const r = ratesFrom(s);
  return costRows.map((p) => {
    const d = unitDemand({ dwell: p.dwell, land_km2: p.land_km2 }, r);
    return { id: p.id, cls: p.cls, addresses: p.dwell, land_km2: p.land_km2, settled_km2: p.settled_km2, base_km: p.base_km,
      letters_week: d.letters_week, dm_week: d.dm_week, parcels_week: d.parcels_week,
      po_id: p.po_id, po_cls: p.po_cls, base_id: p.base_id, base_plant_km: p.base_plant_km };
  });
}

/** Calibration depends on assumptions and demand, not on policy: recompute only when those change. */
function calibrationFor(units: FullCostUnitInput[]): Calibration {
  const key = JSON.stringify([scenario.costing, scenario.demand]);
  if (!cal || key !== calKey) {
    cal = calibrate(units, fullParams(calibrationScenario(scenario, baseline as unknown as Scenario)));
    calKey = key;
  }
  return cal;
}

function emptyArea(): AreaCost {
  return { costYear: 0, addresses: 0, costPerAddressYear: 0, costPerPiece: 0, hoursDay: 0, shareStops: 0, shareLocal: 0, shareStem: 0, beyond: 0,
    full: Object.fromEntries(COMPONENTS.map((c) => [c, 0])) as Record<Component, number>, fullTotal: 0, avoidable: 0, revenue: 0, pieces: 0 };
}

function recompute() {
  if (!costRows.length) return;
  const units = costInputs(scenario);
  const t0 = performance.now();
  const c = calibrationFor(units);
  costSol = evaluateFullCost(units, fullParams(scenario), c);
  costMs = performance.now() - t0;
  daCost.clear();
  fsaCost.clear();
  const acc = new Map<string, AreaCost & { stops: number; local: number; stem: number }>();
  costSol.units.forEach((f, i) => {
    const r = costSol!.route.units[i];
    const a: AreaCost = { costYear: r.costYear, addresses: f.addresses, costPerAddressYear: r.costPerAddressYear,
      costPerPiece: f.pieces > 0 ? r.costYear / f.pieces : 0, hoursDay: r.hoursDay, shareStops: r.shareStops, shareLocal: r.shareLocal,
      shareStem: r.shareStem, beyond: r.beyondDayTrip ? 1 : 0, full: f.cost, fullTotal: f.total, avoidable: f.avoidable, revenue: f.revenue, pieces: f.pieces };
    if (f.addresses > 0) daCost.set(f.id, a);
    const fsa = costRows[i].fsa;
    if (!fsa) return;
    const g = acc.get(fsa) ?? { ...emptyArea(), full: { ...emptyArea().full }, stops: 0, local: 0, stem: 0 };
    g.costYear += a.costYear; g.addresses += a.addresses; g.hoursDay += a.hoursDay; g.beyond += a.beyond; g.pieces += a.pieces;
    g.stops += a.hoursDay * a.shareStops; g.local += a.hoursDay * a.shareLocal; g.stem += a.hoursDay * a.shareStem;
    g.fullTotal += a.fullTotal; g.avoidable += a.avoidable; g.revenue += a.revenue;
    for (const k of COMPONENTS) g.full[k] += a.full[k];
    acc.set(fsa, g);
  });
  for (const [f, g] of acc) {
    if (g.addresses <= 0 || g.hoursDay <= 0) continue;
    fsaCost.set(f, { ...g, costPerAddressYear: g.costYear / g.addresses, costPerPiece: g.pieces > 0 ? g.costYear / g.pieces : 0,
      shareStops: g.stops / g.hoursDay, shareLocal: g.local / g.hoursDay, shareStem: g.stem / g.hoursDay });
  }
  pushStates();
  renderCostSummary();
  lastInputs = units;
}

/** Inputs of the live flow simulation: demand per delivery day and carrier time from the cost model. */
let lastInputs: FullCostUnitInput[] = [];
const daFsa = new Map<string, string>();
function simUnits(): SimUnitInput[] {
  if (!costSol || !lastInputs.length) return [];
  const dv = paramValue<number | string>(scenario, "policy.delivery_days_per_week");
  const days = typeof dv === "number" ? dv : 5;
  return lastInputs.map((u, i) => {
    const r = costSol!.route.units[i];
    if (costRows[i].fsa) daFsa.set(u.id, costRows[i].fsa!);
    return { id: u.id, cls: u.cls, base_id: u.base_id, addresses: u.addresses, letters_day: u.letters_week / days, dm_day: u.dm_week / days,
      parcels_day: u.parcels_week / days, route_hours_day: r.hoursDay, share_stem: r.shareStem, share_stops: r.shareStops, share_local: r.shareLocal };
  });
}

/** Push the chosen cost metric to the map as feature-state "v" (areas without addresses get no state and are drawn grey). */
function pushStates() {
  const m = metric;
  if (!m.state || !costSol) return;
  for (const row of costRows) {
    const c = daCost.get(row.id);
    if (c) map.setFeatureState({ source: "da", id: row.id }, { v: m.state(c) });
    else map.removeFeatureState({ source: "da", id: row.id }, "v");
  }
  if (map.getSource("fsa")) for (const [f, c] of fsaCost) map.setFeatureState({ source: "fsa", id: f }, { v: m.state(c) });
}

/** Canada Post's national figures (policy.delivery_modes): share of addresses and cost per address per year, by mode. */
function nationalModes() {
  const out = {} as Record<DeliveryMode, { share: number; cost: number }>;
  let all = 0;
  for (const m of DELIVERY_MODES) {
    out[m] = { share: paramValue<number>(scenario, `policy.delivery_modes.${m}.share`), cost: paramValue<number>(scenario, `policy.delivery_modes.${m}.cost_cad_per_address_year`) };
    all += out[m].share * out[m].cost;
  }
  return { modes: out, all };
}

function comparisonTable(): string {
  if (!costSol) return "";
  const n = nationalModes();
  const r = costSol.route;
  const c = costSol.calibration;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  return `<table class="ptable cmp"><thead><tr><th>Delivery method</th><th>Model share</th><th>Canada Post share</th><th>Model route $/address/yr</th><th>+ delivery other</th><th>Canada Post $/address/yr</th></tr></thead><tbody>` +
    DELIVERY_MODES.map((m) => `<tr><td>${MODE_LABELS[m]}</td><td class="v">${pct(r.mix[m])}</td><td class="v">${pct(n.modes[m].share)}</td>
      <td class="v prov">${money(r.byMode[m].costPerAddressYear)}</td><td class="v prov">${money(c.deliveryOther[m])}</td><td class="v">${money(n.modes[m].cost)}</td></tr>`).join("") +
    `</tbody></table>${c.routeOvershoot.length ? `<p class="note">Route cost alone is above Canada Post's figure for: ${c.routeOvershoot.map((m) => MODE_LABELS[m].toLowerCase()).join(", ")} (no "delivery other" added there).</p>` : ""}`;
}

/** Stacked bars: cost per address by component for each settlement class, with a line at revenue per address. */
function classBars(): string {
  if (!costSol) return "";
  const rows = CLASSES.filter((c) => costSol!.byClass[c.id]?.addresses).map((c) => {
    const g = costSol!.byClass[c.id];
    const per = Object.fromEntries(COMPONENTS.map((k) => [k, g.cost[k] / g.addresses])) as Record<Component, number>;
    return { c, per, total: COMPONENTS.reduce((a, k) => a + per[k], 0), rev: g.revenue / g.addresses, avoid: g.avoidable / g.addresses };
  });
  const max = Math.max(...rows.map((r) => r.total), ...rows.map((r) => r.rev)) * 1.05;
  const W = 300, x0 = 92, bw = W - x0 - 8, h = 22, gap = 9;
  const sx = (v: number) => (v / max) * bw;
  const bars = rows.map((r, i) => {
    const y = i * (h + gap);
    let x = x0;
    const segs = COMPONENTS.map((k) => { const w = sx(r.per[k]); const seg = `<rect x="${x.toFixed(1)}" y="${y}" width="${Math.max(w, 0).toFixed(1)}" height="${h}" fill="${COMP_COLORS[k]}"><title>${COMPONENT_LABELS[k]}: ${money(r.per[k])}</title></rect>`; x += w; return seg; }).join("");
    const rx = x0 + sx(r.rev);
    return `<text x="0" y="${y + 15}" font-size="11" fill="#4C5760">${esc(r.c.label.replace(/ \(.*\)/, ""))}</text>${segs}
      <line x1="${rx.toFixed(1)}" x2="${rx.toFixed(1)}" y1="${y - 3}" y2="${y + h + 3}" stroke="#1F272D" stroke-width="2"><title>Revenue ${money(r.rev)}</title></line>
      <text x="${(x + 4).toFixed(1)}" y="${y + 15}" font-size="10.5" fill="#1F272D">${money(r.total)}</text>`;
  }).join("");
  const H = rows.length * (h + gap);
  return `<svg viewBox="0 0 ${W + 40} ${H}" width="100%" role="img" aria-label="Cost per address by settlement class">${bars}</svg>
    <div class="legend"><div class="cats">${COMPONENTS.map((k) => `<span><i class="sw" style="background:${COMP_COLORS[k]}"></i>${COMPONENT_LABELS[k].replace(/ \(.*\)/, "")}</span>`).join("")}
    <span><i class="sw" style="background:#1F272D;width:3px"></i>revenue per address</span></div></div>`;
}

function renderCostSummary() {
  if (!costSol) return;
  const t = costSol.totals;
  const p = fullParams(scenario);
  const s = (v: string, k: string) => `<div class="stat prov"><div class="v">${v}</div><div class="k">${k}</div></div>`;
  const sub = costSol.subsidy;
  $("cost-summary").innerHTML = `<div class="stats">` +
    s(money(t.total / t.addresses), "full cost per address per year") + s(money(t.revenue / t.addresses), "revenue per address per year") +
    s(money(t.total), "full cost per year") + s(money(t.revenue - t.total), "revenue minus cost per year") + `</div>
    <p class="note"><strong>${fmt(sub.addresses)} addresses (${Math.round((sub.addresses / t.addresses) * 100)}%)</strong> in ${fmt(sub.units)} areas bring in
    less revenue than the costs that would go away if they were not served this way: a shortfall of <strong>${money(sub.shortfall)} a year</strong>,
    met by the rest of the network. Canada Post's national average cost is ${money(p.costTotal / p.nationalAddresses)} per address.</p>
    ${classBars()}
    <p class="note">Built from Canada Post's 2023 accounts. Routes, truck runs and rural post offices come from the map; processing,
    overhead and delivery costs outside the route are spread to match the accounts. Post office and truck costs, and delivery
    methods by place, are assumptions. Computed for ${fmt(costSol.units.length)} areas in ${costMs.toFixed(0)} ms.</p>
    <details><summary class="note">Delivery cost by method, against Canada Post</summary>${comparisonTable()}</details>`;
}

function renderCostControls() {
  const entries = COST_SLIDERS.map((path) => listParams(scenario).find((e) => e.path === path)).filter((e): e is ParamEntry => !!e);
  renderSliders($("cost-controls"), entries, false);
}

const LIVE_SLIDERS = ["simulation.share_inbound_air", "simulation.share_inbound_rail", "simulation.share_inbound_road"];
const TIMETABLE_SLIDERS = ["simulation.interplant_departure_h", "simulation.linehaul_earliest_departure_h", "simulation.plant_sort_hours",
  "simulation.carrier_start_h"];
const findParams = (paths: string[]) => paths.map((path) => listParams(scenario).find((e) => e.path === path)).filter((e): e is ParamEntry => !!e);
function renderLiveControls() {
  renderSliders($("live-controls"), findParams(LIVE_SLIDERS), false);
  renderSliders($("live-timetable"), findParams(TIMETABLE_SLIDERS), false);
}

// ---------- one office's last mile ----------
const OFFICE_KINDS = new Set(["post_office", "depot", "deposit_centre", "processing_plant", "processing_plant_minor", "unconfirmed"]);
const OFFICE_SLIDERS = ["lastmile.fleet_type", "lastmile.depot_prep_min", "lastmile.van_capacity_parcels"];
function officeDemand(): Map<string, DaDemand> {
  return new Map(lastInputs.map((u) => [u.id, { addresses: u.addresses, letters_week: u.letters_week, dm_week: u.dm_week, parcels_week: u.parcels_week }]));
}
function officeContinuum(baseId: string) {
  if (!costSol) return null;
  let costYear = 0, hoursDay = 0, addresses = 0;
  lastInputs.forEach((u, i) => {
    if (u.base_id !== baseId) return;
    const r = costSol!.route.units[i];
    costYear += r.costYear; hoursDay += r.hoursDay; addresses += u.addresses;
  });
  return addresses ? { costYear, hoursDay, addresses } : null;
}

/** Policy check: the saving the model gives for converting every door address to a community mailbox. */
function conversionCheck(): string {
  if (!costSol) return "";
  const conv = withValue(scenario, "policy.door_to_cmb_conversion", 1);
  const units = costInputs(conv);
  const sol = evaluateFullCost(units, fullParams(conv), calibrationFor(costInputs(scenario)));
  const doors = costSol.route.byMode.door.addresses;
  const per = doors > 0 ? (costSol.totals.total - sol.totals.total) / doors : 0;
  return `<p>Converting every remaining door address to a community mailbox saves <strong>${money(per)} per converted address per year</strong>
    in the model (${money(costSol.totals.total - sol.totals.total)} a year for ${fmt(doors)} addresses in this scenario). Canada Post's own figures:
    about $350 M a year for the ~4 million remaining door addresses (≈ $87 each, with accessibility accommodation), and about $80 M a year for the
    830,000 converted in 2014–15 (≈ $96 each) (Industrial Inquiry Commission report, 2025-05-15, section 9.4.2).</p>`;
}

function validationHtml(): string {
  if (!costSol) return "";
  const t = costSol.totals;
  const pools = costSol.calibration.nationalPools;
  return `<h3>Checks against Canada Post's figures</h3>
    <p>National pools the model fills from Canada Post's 2023 cost of operations ($${fmt(Object.values(pools).reduce((a, b) => a + b, 0) / 1e6)} M):
    delivery $${fmt(pools.delivery / 1e6)} M (cost per address by method × addresses), corporate post offices $${fmt(pools.post_office / 1e6)} M,
    truck runs $${fmt(pools.truck / 1e6)} M, collection and processing $${fmt(pools.processing / 1e6)} M, overhead $${fmt(pools.overhead / 1e6)} M.
    Revenue in this region: ${money(t.revenue / t.addresses)} per address against Canada Post's national ${money(paramValue<number>(scenario, "costing.cp_revenue_cad_m") * 1e6 / paramValue<number>(scenario, "costing.national_addresses"))}
    (which includes other revenue).</p>${conversionCheck()}${comparisonTable()}`;
}

// ---------- panel ----------
function totals(r: DemandRates) {
  return { letters: manifest.region.dwell * r.lettersPerAddressWeek, parcels: manifest.region.dwell * r.parcelsPerAddressWeek };
}

function renderStats() {
  const g = manifest.region;
  const t = totals(ratesFrom(scenario));
  const s = (v: string, k: string, prov = false) => `<div class="stat${prov ? " prov" : ""}"><div class="v">${v}</div><div class="k">${k}</div></div>`;
  $("stats").innerHTML = s(fmt(g.pop), "people (2021 Census)") + s(fmt(g.dwell), "private dwellings") +
    s(`${fmt(g.land_km2)} km²`, "land area") + s(fmt(g.das), `dissemination areas (${fmt(g.blocks)} blocks)`) +
    s(fmt(t.letters), "letters per week", true) + s(fmt(t.parcels), "parcels per week", true) +
    `<div class="foot">* provisional: Canada Post national average rates (2023) × dwellings. ${g.cds} census divisions${g.fsas ? `, ${g.fsas} forward sortation areas` : ""}.</div>`;
}

function renderCliff() {
  const rows = CLASSES.map((c) => manifest.by_class.find((b) => b.cls === c.id) ?? { cls: c.id, pop: 0, dwell: 0, land_km2: 0, das: 0 });
  const D = rows.reduce((a, b) => a + b.dwell, 0);
  const L = rows.reduce((a, b) => a + b.land_km2, 0);
  const W = 340, bh = 22;
  const bar = (y: number, key: "dwell" | "land_km2", tot: number) => {
    let x = 0;
    return rows.map((r, i) => {
      const w = (r[key] / tot) * W;
      const share = (r[key] / tot) * 100;
      const out = `<rect x="${x}" y="${y}" width="${Math.max(w, 0)}" height="${bh}" fill="${CLASSES[i].color}"><title>${CLASSES[i].label}: ${share.toFixed(1)}%</title></rect>` +
        (w > 34 ? `<text x="${x + 4}" y="${y + 15}" fill="#F2EFE8" font-size="11" font-family="JetBrains Mono, monospace">${share < 10 ? share.toFixed(1) : share.toFixed(0)}%</text>` : "");
      x += w;
      return out;
    }).join("");
  };
  $("cliff").innerHTML = `<svg viewBox="0 0 ${W} 94" width="100%" role="img" aria-label="Share of dwellings versus share of land by settlement class">
    <text x="0" y="11" font-size="11.5" fill="#4C5760">Dwellings</text>${bar(16, "dwell", D)}
    <text x="0" y="61" font-size="11.5" fill="#4C5760">Land area</text>${bar(66, "land_km2", L)}</svg>
    <div class="legend"><div class="cats">${CLASSES.map((c) => `<span><i class="sw" style="background:${c.color}"></i>${c.label}</span>`).join("")}</div></div>`;
}

function renderMetricSelect() {
  const sel = $("metric") as HTMLSelectElement;
  sel.innerHTML = METRICS.map((m) => `<option value="${m.id}" ${m.id === metric.id ? "selected" : ""}>${m.label}${m.provisional ? " (provisional)" : ""}</option>`).join("");
  sel.onchange = () => {
    metric = METRICS.find((m) => m.id === sel.value)!;
    repaint();
    pushStates();
    renderLegend();
  };
}

function renderLegend() {
  const el = $("legend");
  if (!metric.log && !metric.linear) {
    el.innerHTML = `<div class="cats">${CLASSES.map((c) => `<span><i class="sw" style="background:${c.color}"></i>${c.label}</span>`).join("")}</div>`;
  } else {
    const ticks = metric.linear ? metric.linear.filter((_, i) => i % 2 === 0).map((v) => (metric.tick ? metric.tick(v) : `${Math.round(v * 100)}%`))
      : metric.log!.filter((_, i) => i % 2 === 0).map((v) => fmtSig(10 ** v));
    el.innerHTML = `<div class="ramp" style="background:linear-gradient(90deg,${(metric.colors ?? RAMP).join(",")})"></div>
      <div class="ticks">${ticks.map((t) => `<span>${t}</span>`).join("")}</div>
      <div class="note" style="margin-top:4px">${metric.unit}${metric.linear ? (metric.tick ? ", stretched scale" : "") : ", log scale"}${metric.provisional ? " · provisional" : ""}</div>`;
  }
  const lay = $("layers");
  lay.innerHTML = TOGGLES.map((t) => {
    const key = t.countKey === "unit" ? unit() : t.countKey;
    const n = key ? manifest.layers[key]?.features : undefined;
    return `<label><input type="checkbox" data-t="${t.id}" ${t.on ? "checked" : ""}/> ${t.label}${n !== undefined ? `<span class="count">${fmt(n)}</span>` : ""}</label>`;
  }).join("");
  lay.querySelectorAll("input").forEach((inp) => (inp.onchange = () => {
    const t = TOGGLES.find((x) => x.id === (inp as HTMLInputElement).dataset.t)!;
    t.on = (inp as HTMLInputElement).checked;
    applyToggles();
  }));
}

function applyToggles() {
  const hidden = unit() === "da" ? "fsa-" : "da-"; // the demand toggle shows only the chosen kind of area
  for (const t of TOGGLES) for (const l of t.layers) {
    if (map.getLayer(l)) map.setLayoutProperty(l, "visibility", t.on && !l.startsWith(hidden) ? "visible" : "none");
  }
}

function repaint() {
  const color = fillColor(metric, ratesFrom(scenario));
  for (const l of FILL_LAYERS) if (map.getLayer(l)) map.setPaintProperty(l, "fill-color", color);
}

function renderUnitSelect() {
  const sel = $("unit") as HTMLSelectElement;
  $("unit-field").style.display = hasFsa() ? "" : "none"; // no FSA file delivered: DAs only
  sel.innerHTML = UNITS.map((u) => `<option value="${u.id}" ${u.id === unit() ? "selected" : ""}>${u.label}</option>`).join("");
  sel.onchange = () => {
    scenario = withValue(scenario, UNIT_PARAM, sel.value);
    applyToggles();
    renderLegend();
    renderDrawer();
  };
}

/** Milestone 2 parameters the cost model already uses (the rest of Milestone 2 is declared, not yet used). */
const IN_USE_M2 = ["costing.", "simulation.", "lastmile.", "policy.door_to_cmb_conversion", "policy.delivery_modes.", "demand.direct_marketing_pieces_per_address_week",
  "facilities.seed_list_path", "facilities.fsa_plant_path"];
const inUse = (e: ParamEntry) => (e.param.milestone ?? 1) <= MILESTONE || IN_USE_M2.some((p) => e.path.startsWith(p));

function activeControls(): ParamEntry[] {
  return listParams(scenario).filter((e) => e.param.ui?.control === "slider" && (e.param.milestone ?? 1) <= MILESTONE);
}

/** The panel shows only the source's title (full citation in the drawer and on hover). */
const shortSource = (src: string) => src.split(/ \(|: |, MD&A/)[0];

function renderControls() {
  renderSliders($("controls"), activeControls(), true);
  $("reset").onclick = () => { scenario = baseline as unknown as Scenario; renderControls(); renderCostControls(); renderLiveControls(); onScenarioChange(); };
}

const OPTION_LABELS: Record<string, string> = FLEET_LABELS;
function renderSliders(el: HTMLElement, entries: ParamEntry[], withReset: boolean, onChange: () => void = onScenarioChange) {
  el.innerHTML = entries.map((e) => {
    const u = e.param.ui!;
    const input = u.control === "select"
      ? `<select data-path="${e.path}">${(u.options ?? []).map((o) => `<option value="${o}" ${o === e.param.value ? "selected" : ""}>${esc(OPTION_LABELS[String(o)] ?? o)}</option>`).join("")}</select>`
      : `<input type="range" min="${u.min}" max="${u.max}" step="${u.step}" value="${e.param.value}" data-path="${e.path}" />`;
    const shown = u.control === "select" ? "" : `${e.param.value} ${esc(e.param.unit)}`;
    return `<div class="ctrl"><div class="row"><span>${esc(e.label)}</span><span class="val" id="v-${e.path}">${shown}</span></div>
      ${input}
      <div class="src" title="${esc(e.param.source)}">${esc(shortSource(e.param.source))} · <span class="badge ${e.param.status}">${e.param.status}</span></div></div>`;
  }).join("") + (withReset ? `<button class="ghost" id="reset" style="font-size:12.5px">Reset to baseline</button>` : "");
  el.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input[type=range], select").forEach((inp) => (inp.oninput = () => {
    const raw = inp.value;
    scenario = withValue(scenario, inp.dataset.path!, raw !== "" && !isNaN(Number(raw)) ? Number(raw) : raw);
    const e = listParams(scenario).find((x) => x.path === inp.dataset.path)!;
    if (inp.tagName !== "SELECT") document.getElementById(`v-${e.path}`)!.textContent = `${e.param.value} ${e.param.unit}`;
    onChange();
  }));
}

function onScenarioChange() {
  renderStats();
  repaint();
  recompute();
  live.rebuild();
  office.rebuild();
  renderUnitSelect(); // "Reset to baseline" also resets the area choice
  applyToggles();
  renderLegend();
  renderDrawer();
}

function renderSourcesFoot() {
  $("sources-foot").innerHTML = `Data: 2021 Census (Statistics Canada, via <a href="https://catalogue.data.gov.bc.ca/" target="_blank" rel="noopener">DataBC</a>),
    © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors (ODbL).
    Rail: NRCan National Railway Network (OGL–Canada).${hasFsa() ? " FSA boundaries: Statistics Canada 2021 (Open Licence)." : ""}
    Basemap <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a>. Built ${esc(manifest.built.slice(0, 10))}.`;
}

// ---------- Assumptions & Methods drawer ----------
const SECTION_TITLES: Record<string, string> = { costing: "Cost model", simulation: "Live flows", lastmile: "Office simulation", aggregation: "Aggregation", network: "Network", facilities: "Facilities",
  demand: "Demand", policy: "Policy", solver: "Solver" };
let drawerTab = "methods";

function renderDrawer() {
  const params = listParams(scenario);
  const sections = [...new Set(params.map((p) => p.section))];
  const tabs = [["methods", "Methods"], ["sources", "Data sources"], ...sections.map((s) => [s, SECTION_TITLES[s] ?? s])];
  $("drawer-tabs").innerHTML = tabs.map(([id, label]) => `<button data-tab="${id}" class="${id === drawerTab ? "on" : ""}">${label}</button>`).join("");
  $("drawer-tabs").querySelectorAll("button").forEach((b) => (b.onclick = () => { drawerTab = b.dataset.tab!; renderDrawer(); }));
  const body = $("drawer-body");
  if (drawerTab === "methods") {
    body.innerHTML = `<p>Scenario <code>${esc(scenario.meta.scenario_id)}</code>, region <strong>${esc(scenario.region.name)}</strong>
      (${scenario.region.census_divisions.length} census divisions: ${esc(scenario.region.census_division_names ?? "")}). Analysis projection ${esc(manifest.crs_analysis ?? scenario.region.crs_analysis)} (national FSA layer in EPSG:3347).</p>` +
      METHODS.map((m) => `<h3>${esc(m.title)} <code style="font-size:11px;color:#6C767E">${esc(m.module)}</code></h3>
        ${m.steps.length ? `<ol>${m.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : ""}
        ${m.formulas ? `<div class="formula">${m.formulas.map(esc).join("\n")}</div>` : ""}
        ${m.limits ? `<p><strong>Limits.</strong> ${m.limits.map(esc).join(" ")}</p>` : ""}`).join("") + validationHtml();
  } else if (drawerTab === "sources") {
    body.innerHTML = `<table class="ptable"><thead><tr><th>Source</th><th>Licence · vintage</th><th>Access</th></tr></thead><tbody>` +
      scenario.data_sources.map((s) => {
        const lock = manifest.sources[s.id];
        const got = lock ? `<div class="why">fetched ${esc(lock.fetched.slice(0, 10))} · ${fmt(lock.bytes / 1048576, 1)} MB${lock.features ? ` · ${fmt(lock.features)} features` : ""} · sha256 ${esc(lock.sha256.slice(0, 12))}…</div>` : `<div class="why">not fetched</div>`;
        return `<tr><td><strong>${esc(s.title)}</strong><div class="why">${esc(s.granularity)}</div><div class="why"><a href="${esc(s.url.split(" ")[0])}" target="_blank" rel="noopener">${esc(s.url)}</a></div>
          ${s.fallback ? `<div class="why">Fallback: ${esc(s.fallback)}</div>` : ""}</td>
          <td>${esc(s.licence)}<div class="why">${esc(s.vintage)}</div></td>
          <td><span class="badge ${s.access === "server" ? "measured" : "placeholder"}">${esc(s.access.replace(/_/g, " "))}</span>${got}</td></tr>`;
      }).join("") + `</tbody></table>`;
  } else {
    const rows = params.filter((p) => p.section === drawerTab);
    body.innerHTML = `<p>Status: <span class="badge measured">measured</span> from our data · <span class="badge cited">cited</span> from a named source ·
      <span class="badge assumed">assumed</span> our judgement · <span class="badge placeholder">placeholder</span> must be replaced before results are trusted.
      Greyed rows are declared now and used from a later milestone.</p>
      <table class="ptable"><thead><tr><th>Parameter</th><th>Value</th><th>Status · source</th></tr></thead><tbody>` +
      rows.map((e) => {
        const later = !inUse(e);
        const v = Array.isArray(e.param.value) ? e.param.value.join(", ") : e.param.value === null ? "none"
          : typeof e.param.value === "object" ? JSON.stringify(e.param.value).replace(/[{}"]/g, " ").replace(/,/g, ", ") : String(e.param.value);
        return `<tr class="${later ? "later" : ""}"><td>${esc(e.label)}${e.param.rationale ? `<div class="why">${esc(e.param.rationale)}</div>` : ""}
          ${e.param.range ? `<div class="why">plausible range ${e.param.range.join("–")}</div>` : ""}</td>
          <td class="v">${esc(v)}<div class="why">${esc(e.param.unit)}</div></td>
          <td><span class="badge ${e.param.status}">${e.param.status}</span> ${later ? `<span class="badge later">from M${e.param.milestone}</span>` : ""}
          <div class="why">${esc(e.param.source)}</div></td></tr>`;
      }).join("") + `</tbody></table>`;
  }
}

$("open-drawer").onclick = () => { $("drawer").classList.add("open"); $("drawer").setAttribute("aria-hidden", "false"); };
$("close-drawer").onclick = () => { $("drawer").classList.remove("open"); $("drawer").setAttribute("aria-hidden", "true"); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("close-drawer").click(); });

init().catch((err) => {
  console.error(err);
  $("loading").textContent = `Could not load data: ${err.message}`;
});
