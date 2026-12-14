// Live flows view: plays back the flow simulation (simulation/flowsim.ts) on the map.
// Region zoom: flow lines sized by pieces per day, plants and bases sized by the mail they hold, areas coloured by the
// share of today's mail delivered. Closer in: trucks, trains, flights, ferries and floatplanes, then carriers on their
// tours. Any piece can be tracked end to end.

import * as maplibregl from "maplibre-gl";
import type { ExpressionSpecification, GeoJSONSource, MapMouseEvent } from "maplibre-gl";
import type { Feature, FeatureCollection } from "geojson";
import { paramValue, type Scenario } from "../../core/scenario";
import type { SimBlocks, SimNetwork, SimUnitInput } from "../../core/network";
import type { SettlementClass } from "../../core/solver";
import { ratesFrom, unitDemand } from "../../demand_model/baseline";
import {
  baseInventory, buildPlan, DAY, deliveredShare, piecePosition, plantInventory, serviceSummary, simParamsFrom, STAGES, stageAt, trackPiece, tripPosition,
  TRIP_LABELS, VEHICLE_MODES, type Itinerary, type SimPlan, type TrackRequest, type Trip, type VehicleMode,
} from "../../simulation/flowsim";

// Vehicle modes: categorical, fixed order, checked with the dataviz palette validator (all pairs; the closest pair,
// air vs road, is also told apart by size: flights and floatplanes are drawn larger with a white ring).
export const MODE_COLORS: Record<VehicleMode, string> = { road: "#3366B8", carrier: "#D29A1C", ferry: "#00927F", rail: "#B03A2E", air: "#9C6FD1" };
const MODE_NAMES: Record<VehicleMode, string> = { road: "Truck", carrier: "Letter carrier", ferry: "On a car ferry", rail: "Intermodal train", air: "Flight or floatplane" };
const RAMP = ["#F2EFE8", "#DCE6DF", "#AFCFCB", "#6FA7A5", "#2F7F80", "#1A6B6D", "#0E3E40"];
const SPEEDS: Array<[number, string]> = [[60, "1 min / s"], [300, "5 min / s"], [900, "15 min / s"], [1800, "30 min / s"], [3600, "1 h / s"]];

export interface LiveAssetSpec {
  sim_network: string;
  sim_blocks: string;
  sim_units?: string;
  isNational?: boolean;
}

interface NationalUnitMeta {
  id: string;
  prov: string;
  cls: SettlementClass;
  base_id: string;
  addresses: number;
  land_km2: number;
}

export interface LiveDeps {
  map: maplibregl.Map;
  scenario: () => Scenario;
  units: () => SimUnitInput[];
  daFsa: () => Map<string, string>;
  unit: () => "da" | "fsa";
  assets: () => LiveAssetSpec | null;
  provinceLabel: () => string;
  onOffice?: (baseId: string) => void; // open the single-office last-mile view
}

const $ = (id: string) => document.getElementById(id)!;
const nf = new Intl.NumberFormat("en-CA");
const fmtN = (v: number) => { const x = Math.max(0, v); return x >= 1e6 ? `${(x / 1e6).toFixed(2)} M` : x >= 1e4 ? `${Math.round(x / 1000)}k` : nf.format(Math.round(x)); };
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const DAY_NAMES = ["Evening before", "Delivery day", "Next day", "Two days later", "Three days later"];
export function clock(t: number) {
  const d = Math.floor(t / DAY);
  const s = ((t % DAY) + DAY) % DAY;
  return { day: DAY_NAMES[Math.max(0, Math.min(4, d))], hm: `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}` };
}
const when = (t: number) => { const c = clock(t); return `${c.hm} <span class="day">${c.day.toLowerCase()}</span>`; };

export function createLive(deps: LiveDeps) {
  const { map } = deps;
  let net: SimNetwork | null = null;
  let blocks: SimBlocks | null = null;
  let nationalMeta: NationalUnitMeta[] | null = null;
  let isNationalMode = false;
  let plan: SimPlan | null = null;
  let loadedAssetKey = "";
  const assetCache = new Map<string, { net: SimNetwork; blocks: SimBlocks; nationalMeta: NationalUnitMeta[] | null; isNational: boolean }>();
  let active = false;
  let playing = true;
  let speed = 900;
  let simT = 0;
  let last = 0, lastVeh = 0, lastAgg = 0;
  let track: Itinerary | null = null;
  let trackReq: TrackRequest | null = null;
  let follow = true;
  let followStep = -1;
  let picking = false;
  let seed = 1;
  let rebuildTimer = 0;
  const liveState = new Map<string, number>();

  async function loadProvinceAssets(a: LiveAssetSpec) {
    const key = a.sim_network;
    let cached = assetCache.get(key);
    if (!cached) {
      const reqs: Promise<unknown>[] = [
        fetch(`${import.meta.env.BASE_URL}${a.sim_network}`).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status} loading ${a.sim_network}`); return r.json(); }),
        fetch(`${import.meta.env.BASE_URL}${a.sim_blocks}`).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status} loading ${a.sim_blocks}`); return r.json(); }),
      ];
      if (a.sim_units) {
        reqs.push(fetch(`${import.meta.env.BASE_URL}${a.sim_units}`).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status} loading ${a.sim_units}`); return r.json(); }));
      }
      const [n, b, u] = await Promise.all(reqs);
      cached = {
        net: n as SimNetwork,
        blocks: b as SimBlocks,
        nationalMeta: (u as NationalUnitMeta[] | undefined) ?? null,
        isNational: Boolean(a.isNational || a.sim_units),
      };
      assetCache.set(key, cached);
    }
    net = cached.net;
    blocks = cached.blocks;
    nationalMeta = cached.nationalMeta;
    isNationalMode = cached.isNational;
    loadedAssetKey = key;
  }

  function activeSimUnits(): SimUnitInput[] {
    if (!isNationalMode || !nationalMeta) return deps.units();
    const s = deps.scenario();
    const r = ratesFrom(s);
    const dv = paramValue<number | string>(s, "policy.delivery_days_per_week");
    const days = typeof dv === "number" ? dv : 5;
    const shiftH = paramValue<number>(s, "costing.shift_hours");
    return nationalMeta.map((u) => {
      const d = unitDemand({ dwell: u.addresses, land_km2: u.land_km2 }, r);
      const addrPerShift = u.cls === "rural_remote" ? 260 : u.cls === "rural_metro" ? 360 : 520;
      const hoursDay = Math.max(1.5, (u.addresses / addrPerShift) * shiftH);
      const stem = u.cls === "rural_remote" ? 0.35 : u.cls === "rural_metro" ? 0.24 : 0.12;
      return {
        id: u.id,
        cls: u.cls,
        base_id: u.base_id,
        addresses: u.addresses,
        letters_day: d.letters_week / days,
        dm_day: d.dm_week / days,
        parcels_day: d.parcels_week / days,
        route_hours_day: hoursDay,
        share_stem: stem,
        share_stops: (1 - stem) * 0.62,
        share_local: (1 - stem) * 0.38,
      };
    });
  }

  function updateScopeNote(a: LiveAssetSpec | null) {
    const note = $("live-scope-note");
    if (!a) {
      note.hidden = false;
      note.textContent = `Live flow assets unavailable for ${deps.provinceLabel()}.`;
      return;
    }
    if (a.isNational) {
      note.hidden = false;
      note.textContent = "Pan-Canada national backbone (21 Canada Post plants, 347 regional bases, 1,643 FSAs — CN/CPKC rail, overnight air cargo, ferries & highway trunks). Select BC for 549-office street-level DA/block detail.";
    } else {
      note.hidden = true;
    }
  }

  function clearLiveFeatureStates() {
    for (const key of liveState.keys()) {
      if (key.startsWith("n:")) {
        if (map.getSource("national-fsa")) map.removeFeatureState({ source: "national-fsa", id: key.slice(2) }, "live");
      } else if (key.startsWith("f")) {
        if (map.getSource("fsa")) map.removeFeatureState({ source: "fsa", id: key.slice(1) }, "live");
      } else {
        if (map.getSource("da")) map.removeFeatureState({ source: "da", id: key }, "live");
      }
    }
    liveState.clear();
  }

  function syncProvince() {
    const a = deps.assets();
    const btn = $("live-start") as HTMLButtonElement;
    if (!active) {
      if (a) {
        btn.disabled = false;
        btn.textContent = `Start the live day (${deps.provinceLabel()})`;
        updateScopeNote(a);
      } else {
        btn.disabled = true;
        btn.textContent = "Live day unavailable for this province";
        updateScopeNote(null);
      }
      return;
    }
    updateScopeNote(a);
    if (a && a.sim_network !== loadedAssetKey) {
      void loadProvinceAssets(a).then(() => {
        clearLiveFeatureStates();
        track = null;
        trackReq = null;
        build();
        (map.getSource("live-net") as GeoJSONSource | undefined)?.setData(netGeo());
        (map.getSource("live-path") as GeoJSONSource | undefined)?.setData(EMPTY);
        renderTracker();
        lastAgg = 0;
      });
    }
  }

  async function start() {
    if (active) return;
    const a = deps.assets();
    if (!a) { syncProvince(); return; }
    $("live-start").textContent = `Loading ${deps.provinceLabel()} network…`;
    ($("live-start") as HTMLButtonElement).disabled = true;
    await loadProvinceAssets(a);
    if (!isNationalMode) {
      while (!deps.units().length) await new Promise((r) => setTimeout(r, 100));
    }
    build();
    addLayers();
    active = true;
    simT = plan!.params.clockStart;
    $("live-start").hidden = true;
    updateScopeNote(a);
    $("live-body").hidden = false;
    $("timebar").hidden = false;
    renderTimebar();
    renderLegend();
    wirePanel();
    last = performance.now();
    requestAnimationFrame(frame);
  }

  function build() {
    plan = buildPlan(net!, blocks!, activeSimUnits(), simParamsFrom(deps.scenario()));
    if (trackReq) track = trackPiece(plan, net!, trackReq);
    renderTotals();
    renderChart(simT ? windowT(simT) : plan.params.clockStart);
  }

  /** Scenario changed: rebuild the timetable (debounced; the cost model's carrier hours feed it). */
  function rebuild() {
    if (!active) return;
    clearTimeout(rebuildTimer);
    rebuildTimer = window.setTimeout(() => {
      build();
      (map.getSource("live-net") as GeoJSONSource).setData(netGeo());
      if (track) { (map.getSource("live-path") as GeoJSONSource).setData(pathGeo()); renderTracker(); }
      lastAgg = 0;
    }, 250);
  }

  // ---------- map layers ----------
  function netGeo(): FeatureCollection {
    const feats: Feature[] = [];
    net!.legs.forEach((leg, i) => {
      for (const s of leg.segs) {
        if (s.c.length < 2) continue;
        feats.push({ type: "Feature", geometry: { type: "LineString", coordinates: s.c }, properties: { m: s.m, vol: plan!.legVolume[i], kind: leg.kind, n: s.n ?? "" } });
      }
    });
    return { type: "FeatureCollection", features: feats };
  }

  function hubGeo(t: number): FeatureCollection {
    const P = plan!.params;
    const feats: Feature[] = [];
    for (const p of plan!.plants) feats.push({ type: "Feature", geometry: { type: "Point", coordinates: [p.lon, p.lat] },
      properties: { id: p.id, plant: 1, inv: plantInventory(plan!, p, t), name: p.name } });
    for (const b of plan!.bases.values()) if (!b.direct) feats.push({ type: "Feature", geometry: { type: "Point", coordinates: [b.lon, b.lat] },
      properties: { id: b.id, plant: 0, inv: baseInventory(b, t, P), name: b.name } });
    return { type: "FeatureCollection", features: feats };
  }

  const EMPTY: FeatureCollection = { type: "FeatureCollection", features: [] };
  function addLayers() {
    const fillBefore = map.getLayer("da-line") ? "da-line" : undefined;
    const liveFill = (src: string): maplibregl.FillLayerSpecification => ({
      id: `live-${src}`, type: "fill", source: src,
      paint: {
        "fill-color": ["interpolate", ["linear"], ["to-number", ["coalesce", ["feature-state", "live"], 0]], ...RAMP.flatMap((c, i) => [i / (RAMP.length - 1), c])] as unknown as ExpressionSpecification,
        "fill-opacity": ["case", ["==", ["typeof", ["feature-state", "live"]], "number"], 0.82, 0] as unknown as ExpressionSpecification,
      },
    });
    if (map.getSource("national-fsa")) map.addLayer(liveFill("national-fsa"), map.getLayer("national-fsa-line") ? "national-fsa-line" : undefined);
    map.addLayer(liveFill("da"), fillBefore);
    if (map.getSource("fsa")) map.addLayer(liveFill("fsa"), map.getLayer("fsa-line") ? "fsa-line" : undefined);
    map.addSource("live-net", { type: "geojson", data: netGeo() });
    const modeColor = ["match", ["get", "m"], ...VEHICLE_MODES.flatMap((m) => [m, MODE_COLORS[m]]), "#888"] as unknown as ExpressionSpecification;
    const volW: ExpressionSpecification = ["interpolate", ["linear"], ["sqrt", ["get", "vol"]], 0, 0.6, 100, 1.5, 400, 3.5, 1200, 7];
    map.addLayer({ id: "live-net-ferry-air", type: "line", source: "live-net", filter: ["in", ["get", "m"], ["literal", ["ferry", "air"]]],
      layout: { "line-cap": "butt" }, paint: { "line-color": modeColor, "line-opacity": 0.6, "line-width": volW, "line-dasharray": [1.2, 1.2] } });
    map.addLayer({ id: "live-net-line", type: "line", source: "live-net", filter: ["!", ["in", ["get", "m"], ["literal", ["ferry", "air"]]]],
      layout: { "line-join": "round", "line-cap": "round" }, paint: { "line-color": modeColor, "line-opacity": 0.42, "line-width": volW } });
    map.addSource("live-path", { type: "geojson", data: EMPTY });
    map.addLayer({ id: "live-path", type: "line", source: "live-path", layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": "#1F272D", "line-width": 2.2, "line-dasharray": [2, 1.5], "line-opacity": 0.8 } });
    map.addSource("live-hubs", { type: "geojson", data: hubGeo(simT) });
    map.addLayer({ id: "live-hubs", type: "circle", source: "live-hubs", paint: {
      "circle-color": ["case", ["==", ["get", "plant"], 1], "#2A343B", "#F2EFE8"],
      "circle-stroke-color": ["case", ["==", ["get", "plant"], 1], "#B58129", "#2A343B"],
      "circle-stroke-width": ["case", ["==", ["get", "plant"], 1], 3, 1.2],
      "circle-opacity": 0.9,
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, ["+", 2, ["*", 0.012, ["sqrt", ["get", "inv"]]]], 11, ["+", 4, ["*", 0.04, ["sqrt", ["get", "inv"]]]]],
    } });
    map.addSource("live-veh", { type: "geojson", data: EMPTY });
    map.addLayer({ id: "live-veh", type: "circle", source: "live-veh", paint: {
      "circle-color": ["match", ["get", "m"], ...VEHICLE_MODES.flatMap((m, i) => [i, MODE_COLORS[m]]), "#888"] as unknown as ExpressionSpecification,
      "circle-radius": ["interpolate", ["linear"], ["zoom"],
        5, ["case", ["==", ["get", "c"], 1], 0.8, ["+", 3, ["*", 0.006, ["sqrt", ["get", "load"]]]]],
        11, ["case", ["==", ["get", "c"], 1], 3, ["+", 5, ["*", 0.015, ["sqrt", ["get", "load"]]]]],
        14, ["case", ["==", ["get", "c"], 1], 5.5, ["+", 6, ["*", 0.02, ["sqrt", ["get", "load"]]]]]] as unknown as ExpressionSpecification,
      "circle-stroke-color": "#FFFFFF",
      "circle-stroke-width": ["interpolate", ["linear"], ["zoom"],
        9, ["case", ["==", ["get", "m"], 3], 2, ["==", ["get", "c"], 1], 0, 1.2],
        12, ["case", ["==", ["get", "m"], 3], 2, ["==", ["get", "c"], 1], 1, 1.2]] as unknown as ExpressionSpecification,
    } });
    map.addSource("live-piece", { type: "geojson", data: EMPTY });
    map.addLayer({ id: "live-piece-halo", type: "circle", source: "live-piece", paint: { "circle-radius": 13, "circle-color": "#C0553A", "circle-opacity": 0.22 } });
    map.addLayer({ id: "live-piece", type: "circle", source: "live-piece", paint: { "circle-radius": 6.5, "circle-color": "#C0553A", "circle-stroke-color": "#FFFFFF", "circle-stroke-width": 2.5 } });
    map.addLayer({ id: "live-piece-label", type: "symbol", source: "live-piece", layout: { "text-field": ["get", "label"], "text-font": ["Noto Sans Bold"],
      "text-size": 12, "text-offset": [0, -1.6], "text-anchor": "bottom" }, paint: { "text-color": "#1F272D", "text-halo-color": "#FFFFFF", "text-halo-width": 1.6 } });
    for (const l of ["live-veh", "live-hubs"]) {
      map.on("mouseenter", l, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", l, () => (map.getCanvas().style.cursor = picking ? "crosshair" : ""));
    }
    map.on("dragstart", () => { if (follow && track) { follow = false; ($("tr-follow") as HTMLInputElement | null)?.removeAttribute("checked"); renderTracker(); } });
  }

  // ---------- frame loop ----------
  function endTime() { return track ? Math.max(plan!.params.clockEnd, track.delivered + 1800) : plan!.params.clockEnd; }
  function startTime() { return track ? Math.min(plan!.params.clockStart, track.posted - 600) : plan!.params.clockStart; }
  /** The same moment folded into the simulated window (the timetable repeats daily). */
  function windowT(t: number) {
    const P = plan!.params;
    if (t >= P.clockStart && t <= P.clockEnd) return t;
    return P.clockStart + ((((t - P.clockStart) % DAY) + DAY) % DAY);
  }

  function frame(now: number) {
    if (!active) return;
    const dt = Math.min(0.25, (now - last) / 1000);
    last = now;
    if (playing) {
      simT += dt * speed;
      if (simT > endTime()) {
        if (track) { simT = endTime(); playing = false; renderTimebar(); }
        else simT = startTime();
      }
    }
    if (now - lastVeh > 50) { lastVeh = now; updateVehicles(); updatePiece(); updateClock(); }
    if (now - lastAgg > 500) { lastAgg = now; updateAggregates(); }
    requestAnimationFrame(frame);
  }

  function onboard(tr: Trip, t: number, k: number): number {
    const tt = t - k * DAY;
    if (tr.kind === "carrier") {
      let d = 0;
      for (let i = 0; i < tr.dt!.length && tr.dt![i] <= tt; i++) d += tr.dp![i];
      return Math.max(0, tr.pieces - d);
    }
    if (tr.kind === "collection") return tr.stops.reduce((a, s) => a + (s.t <= tt ? s.pieces : 0), 0);
    if (tr.kind === "outbound") return tr.pieces;
    return tr.pieces - tr.stops.reduce((a, s) => a + (s.t <= tt ? s.pieces : 0), 0);
  }

  function updateVehicles() {
    const z = map.getZoom();
    const showCarriers = z >= 7;
    const b = map.getBounds();
    const padX = (b.getEast() - b.getWest()) * 0.1, padY = (b.getNorth() - b.getSouth()) * 0.1;
    const W = b.getWest() - padX, E = b.getEast() + padX, S = b.getSouth() - padY, N = b.getNorth() + padY;
    const feats: Feature[] = [];
    for (const tr of plan!.trips) {
      const c = tr.kind === "carrier";
      if (c && !showCarriers) continue;
      const p = tripPosition(tr, simT);
      if (!p || p.lon < W || p.lon > E || p.lat < S || p.lat > N) continue;
      feats.push({ type: "Feature", geometry: { type: "Point", coordinates: [p.lon, p.lat] },
        properties: { id: tr.id, m: p.mode, c: c ? 1 : 0, load: onboard(tr, simT, p.k) } });
    }
    (map.getSource("live-veh") as GeoJSONSource).setData({ type: "FeatureCollection", features: feats });
  }

  function updatePiece() {
    const src = map.getSource("live-piece") as GeoJSONSource;
    if (!track) { src.setData(EMPTY); return; }
    const pos = piecePosition(plan!, track, simT);
    const delivered = simT >= track.delivered;
    src.setData({ type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Point", coordinates: [pos.lon, pos.lat] },
      properties: { label: delivered ? "Delivered" : `Your ${track.pieceType}` } }] });
    if (pos.step !== followStep) {
      followStep = pos.step;
      renderTracker();
      if (follow) {
        const s = track.steps[pos.step];
        const zoom = s.kind === "delivered" ? 14 : s.mode === "carrier" ? 13.5 : s.mode === "air" || s.mode === "rail" ? 6.6 : s.mode ? 8.6 : 11.5;
        map.easeTo({ center: [pos.lon, pos.lat], zoom, duration: 900 });
        return;
      }
    }
    if (follow && !map.isMoving()) map.jumpTo({ center: [pos.lon, pos.lat] });
  }

  function updateAggregates() {
    const tw = windowT(simT);
    (map.getSource("live-hubs") as GeoJSONSource).setData(hubGeo(tw));
    // areas: share of today's mail delivered
    const share = deliveredShare(plan!, tw);
    if (isNationalMode && map.getSource("national-fsa")) {
      for (const [fsaId, v] of share) {
        const r = Math.round(v * 50) / 50;
        const key = `n:${fsaId}`;
        if (liveState.get(key) !== r) {
          map.setFeatureState({ source: "national-fsa", id: fsaId }, { live: r });
          liveState.set(key, r);
        }
      }
      renderNow(tw);
      return;
    }
    const src = deps.unit();
    if (src === "da") {
      for (const [da, v] of share) {
        const r = Math.round(v * 50) / 50;
        if (liveState.get(da) !== r) { map.setFeatureState({ source: "da", id: da }, { live: r }); liveState.set(da, r); }
      }
    } else if (map.getSource("fsa")) {
      const fsa = deps.daFsa();
      const acc = new Map<string, [number, number]>();
      for (const [da, v] of share) {
        const f = fsa.get(da); if (!f) continue;
        const u = plan!.units.get(da)!;
        const a = acc.get(f) ?? [0, 0];
        a[0] += v * u.pieces; a[1] += u.pieces; acc.set(f, a);
      }
      for (const [f, [d, n]] of acc) {
        const r = Math.round((d / n) * 50) / 50;
        if (liveState.get(`f${f}`) !== r) { map.setFeatureState({ source: "fsa", id: f }, { live: r }); liveState.set(`f${f}`, r); }
      }
    }
    renderNow(tw);
  }

  // ---------- panel ----------
  function renderNow(tw: number) {
    const s = stageAt(plan!, tw);
    const max = Math.max(...s, 1);
    $("live-now").innerHTML = `<table class="stage-list" aria-label="Pieces by stage at ${clock(tw).hm}">${STAGES.map((label, i) =>
      `<tr><td>${label}</td><td class="bar"><i style="width:${(100 * Math.max(0, s[i])) / max}%"></i></td><td class="n">${fmtN(s[i])}</td></tr>`).join("")}</table>`;
    const P = plan!.params;
    const cur = document.getElementById("chart-cursor");
    if (cur) { const x = (((tw - P.clockStart) / (P.clockEnd - P.clockStart)) * 340).toFixed(1); cur.setAttribute("x1", x); cur.setAttribute("x2", x); }
  }

  function renderChart(tw: number) {
    const P = plan!.params;
    const W = 340, H = 92, top = 6, bottom = 18;
    const d = plan!.stages[8];
    const tot = plan!.totals.pieces || 1;
    const x = (t: number) => ((t - P.clockStart) / (P.clockEnd - P.clockStart)) * W;
    const y = (v: number) => top + (1 - v / tot) * (H - top - bottom);
    let path = `M0,${y(0)}`;
    for (let i = 0; i < d.length; i++) path += `L${x(plan!.binStart + i * plan!.binSec).toFixed(1)},${y(d[i]).toFixed(1)}`;
    path += `L${W},${y(0)}Z`;
    const ticks = [18, 24, 30, 36, 42].map((h) => h * 3600).filter((t) => t >= P.clockStart && t <= P.clockEnd);
    $("live-chart").innerHTML = `<div class="chart-title">Share of today's mail delivered</div>
      <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Share of today's mail delivered over the simulated day">
      <line x1="0" x2="${W}" y1="${y(tot)}" y2="${y(tot)}" stroke="#D3CEC2" stroke-dasharray="2 3"/>
      <line x1="0" x2="${W}" y1="${y(0)}" y2="${y(0)}" stroke="#B8B2A4"/>
      <path d="${path}" fill="#AFCFCB" stroke="#1A6B6D" stroke-width="2"/>
      ${ticks.map((t) => `<text x="${x(t)}" y="${H - 4}" font-size="10" text-anchor="${x(t) > W - 20 ? "end" : x(t) < 20 ? "start" : "middle"}" fill="#6C767E" font-family="JetBrains Mono, monospace">${clock(t).hm}</text>`).join("")}
      <text x="2" y="${y(tot) + 11}" font-size="10" fill="#6C767E" font-family="JetBrains Mono, monospace">100%</text>
      <line id="chart-cursor" x1="${x(tw)}" x2="${x(tw)}" y1="${top}" y2="${y(0)}" stroke="#C0553A" stroke-width="2"/>
      <rect id="chart-hit" x="0" y="0" width="${W}" height="${H}" fill="transparent"/></svg>
      <div class="chart-tip" id="chart-tip"></div>`;
    const hit = document.getElementById("chart-hit")!;
    hit.addEventListener("mousemove", (e) => {
      const r = (hit as unknown as SVGRectElement).getBoundingClientRect();
      const t = P.clockStart + ((e.clientX - r.left) / r.width) * (P.clockEnd - P.clockStart);
      const i = Math.max(0, Math.min(d.length - 1, Math.floor((t - plan!.binStart) / plan!.binSec)));
      const tip = $("chart-tip");
      tip.style.display = "block";
      tip.style.left = `${Math.min(r.width - 120, Math.max(0, e.clientX - r.left))}px`;
      tip.textContent = `${clock(t).hm}: ${Math.round((100 * d[i]) / tot)}% delivered`;
    });
    hit.addEventListener("mouseleave", () => ($("chart-tip").style.display = "none"));
    hit.addEventListener("click", (e) => {
      const r = (hit as unknown as SVGRectElement).getBoundingClientRect();
      simT = P.clockStart + ((e.clientX - r.left) / r.width) * (P.clockEnd - P.clockStart);
      lastAgg = 0;
    });
  }

  function renderService() {
    const sv = serviceSummary(plan!, net!);
    const STEPS = ["#1A6B6D", "#6FA7A5", "#C9DCD8"];
    const NAMES = ["first morning", "1 day late", "2+ days late"];
    const CLS: Array<[string, string]> = [["large_urban", "Large urban"], ["medium_urban", "Medium urban"], ["small_urban", "Small urban"],
      ["rural_metro", "Rural, near a city"], ["rural_remote", "Rural, remote"]];
    const bar = (sh: [number, number, number]) => `<div class="svc-bar">${sh.map((x, i) => x > 0.001 ? `<i style="width:${100 * x}%;background:${STEPS[i]}" title="${NAMES[i]}: ${Math.round(100 * x)}%"></i>` : "").join("")}</div>`;
    $("live-service").innerHTML = `<p class="svc-head"><strong>${Math.round(100 * sv.overall[0])}%</strong> of mail reaches its carrier on the first morning it could;
      ${Math.round(100 * sv.overall[1])}% waits a day for a missed truck and ${Math.round(100 * sv.overall[2])}% two or more.</p>
      <table class="svc">${CLS.filter(([c]) => sv.byClass[c]).map(([c, l]) => `<tr><td>${l}</td><td>${bar(sv.byClass[c].share)}</td><td class="n">${Math.round(100 * sv.byClass[c].share[0])}%</td></tr>`).join("")}</table>
      <div class="cats svc-legend">${NAMES.map((n, i) => `<span><i class="sw" style="background:${STEPS[i]}"></i>${n}</span>`).join("")}</div>`;
  }

  function renderTotals() {
    renderService();
    const t = plan!.totals;
    const P = plan!.params;
    $("live-totals").innerHTML = `<div class="stats">
      <div class="stat"><div class="v">${fmtN(t.pieces)}</div><div class="k">pieces delivered per delivery day</div></div>
      <div class="stat"><div class="v">${fmtN(t.carriers)}</div><div class="k">carrier shifts</div></div>
      <div class="stat"><div class="v">${t.trucks}</div><div class="k">truck, train, flight and floatplane trips</div></div>
      <div class="stat"><div class="v">${fmtN(t.vehicleKm)} km</div><div class="k">driven by trucks and floatplanes</div></div>
      <div class="foot">Origin of delivered mail: posted in the region ${Math.round((100 * t.local) / t.pieces)}%, flights ${Math.round((100 * t.air) / t.pieces)}%,
        trains ${Math.round((100 * t.rail) / t.pieces)}%, highway trucks ${Math.round((100 * t.road) / t.pieces)}% (assumed).
        ${t.lateBases} bases get their truck too late for an ${clock(P.carrierStart).hm} start; the last carriers leave at ${clock(t.latestStart).hm}.
        Timetable built in ${Math.round(plan!.buildMs)} ms.</div></div>`;
  }

  function renderLegend() {
    $("live-legend").innerHTML = `<div class="cats">${VEHICLE_MODES.map((m) => `<span><i class="dot" style="background:${MODE_COLORS[m]}"></i>${MODE_NAMES[m]}</span>`).join("")}
      <span><i class="dot hub"></i>Base (size: mail held)</span><span><i class="dot plant"></i>Processing plant</span></div>
      <p class="note">Lines: road, ferry, rail and flight legs, width by pieces per day. Areas: share of today's mail delivered.
      Carriers appear from zoom 7; vehicle size shows the load on board.</p>`;
  }

  function wirePanel() {
    $("live-random").onclick = () => trackNew({ seed: seed++, origin: originChoice() });
    $("live-pick").onclick = () => {
      picking = !picking;
      $("live-pick").classList.toggle("on", picking);
      $("live-pick").textContent = picking ? "Click an area on the map…" : "Pick a destination on the map";
      map.getCanvas().style.cursor = picking ? "crosshair" : "";
    };
  }
  const originChoice = () => { const v = ($("live-origin") as HTMLSelectElement).value; return v === "any" ? undefined : (v as TrackRequest["origin"]); };

  function trackNew(req: TrackRequest) {
    const it = trackPiece(plan!, net!, req);
    if (!it) return;
    trackReq = req;
    track = it;
    follow = true;
    followStep = -1;
    simT = Math.max(startTime(), it.posted - 300);
    playing = true;
    if (speed > 1800) speed = 900;
    (map.getSource("live-path") as GeoJSONSource).setData(pathGeo());
    renderTimebar();
    renderTracker();
  }

  function pathGeo(): FeatureCollection {
    if (!track) return EMPTY;
    const coords: number[][] = [];
    for (const s of track.steps) {
      if (s.kind !== "ride" || s.tripId === undefined) { coords.push([s.lon, s.lat]); continue; }
      const tr = plan!.trips[s.tripId];
      const a = s.t0 - (s.offset ?? 0), b = s.t1 - (s.offset ?? 0);
      const p0 = tripPosition(tr, a);
      if (p0) coords.push([p0.lon, p0.lat]);
      for (let i = 0; i < tr.t.length; i++) if (tr.t[i] > a && tr.t[i] < b) coords.push([tr.lon[i], tr.lat[i]]);
      const p1 = tripPosition(tr, b);
      if (p1) coords.push([p1.lon, p1.lat]);
    }
    return { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "LineString", coordinates: coords }, properties: {} }] };
  }

  function renderTracker() {
    const el = $("tracker");
    if (!track) { el.hidden = true; return; }
    el.hidden = false;
    const cur = piecePosition(plan!, track, simT).step;
    const hours = (track.delivered - track.posted) / 3600;
    el.innerHTML = `<div class="tr-head"><div><div class="eyebrow">Tracking one ${track.pieceType}</div>
        <div class="tr-route">${esc(track.origin)} → ${esc(track.destLabel)}</div>
        <div class="tr-sum">${hours.toFixed(1)} h door to door${track.extraDays ? ` · waited ${track.extraDays} extra day${track.extraDays > 1 ? "s" : ""} for a missed truck` : ""}</div></div>
        <button class="ghost" id="tr-close" aria-label="Stop tracking">×</button></div>
      <ol class="tr-steps">${track.steps.map((s, i) => `<li class="${i === cur ? "cur" : i < cur ? "done" : ""}" data-i="${i}">
        <span class="t">${when(s.t0)}</span>
        <span class="lbl">${s.mode ? `<i class="dot" style="background:${MODE_COLORS[s.mode]}"></i>` : `<i class="dot hub"></i>`}${esc(s.label)}${s.detail ? `<span class="det">${esc(s.detail)}</span>` : ""}</span></li>`).join("")}</ol>
      <div class="tr-foot"><label><input type="checkbox" id="tr-follow" ${follow ? "checked" : ""}/> Follow on the map</label>
        <button class="ghost" id="tr-again">Track another</button></div>`;
    $("tr-close").onclick = () => { track = null; trackReq = null; (map.getSource("live-path") as GeoJSONSource).setData(EMPTY); renderTracker(); renderTimebar(); };
    $("tr-again").onclick = () => trackNew({ seed: seed++, origin: originChoice() });
    ($("tr-follow") as HTMLInputElement).onchange = (e) => { follow = (e.target as HTMLInputElement).checked; followStep = -1; };
    el.querySelectorAll<HTMLLIElement>("li").forEach((li) => (li.onclick = () => { simT = track!.steps[Number(li.dataset.i)].t0 + 1; followStep = -1; }));
  }

  function renderTimebar() {
    const P = plan!.params;
    $("timebar").innerHTML = `<button id="tb-play" class="tb-btn" aria-label="${playing ? "Pause" : "Play"}">${playing ? "❚❚" : "▶"}</button>
      <div class="tb-clock"><span id="tb-time">--:--</span><span id="tb-day"></span></div>
      <input type="range" id="tb-scrub" min="${startTime()}" max="${endTime()}" step="60" value="${simT}" aria-label="Time of day"/>
      <select id="tb-speed" aria-label="Playback speed">${SPEEDS.map(([v, l]) => `<option value="${v}" ${v === speed ? "selected" : ""}>${l}</option>`).join("")}</select>`;
    $("tb-play").onclick = () => { playing = !playing; if (playing && simT >= endTime()) simT = startTime(); renderTimebar(); };
    const sc = $("tb-scrub") as HTMLInputElement;
    sc.oninput = () => { simT = Number(sc.value); lastAgg = 0; followStep = -1; };
    ($("tb-speed") as HTMLSelectElement).onchange = (e) => (speed = Number((e.target as HTMLSelectElement).value));
    void P;
  }

  function updateClock() {
    const c = clock(simT);
    $("tb-time").textContent = c.hm;
    $("tb-day").textContent = c.day;
    const sc = document.getElementById("tb-scrub") as HTMLInputElement | null;
    if (sc && document.activeElement !== sc) sc.value = String(simT);
  }

  // ---------- clicks ----------
  /** Called first by the page's click handler; returns true when the live view handled the click. */
  function handleClick(e: MapMouseEvent): boolean {
    if (!active) return false;
    if (picking) {
      const f = map.queryRenderedFeatures(e.point, { layers: ["live-da", "da-fill"].filter((l) => map.getLayer(l)) })[0];
      const da = f?.id !== undefined ? String(f.id) : (f?.properties?.dauid as string | undefined);
      if (da && plan!.units.has(da)) {
        picking = false;
        $("live-pick").classList.remove("on");
        $("live-pick").textContent = "Pick a destination on the map";
        map.getCanvas().style.cursor = "";
        trackNew({ seed: seed++, destDa: da, origin: originChoice() });
      }
      return true;
    }
    const pad = 6;
    const box: [maplibregl.PointLike, maplibregl.PointLike] = [[e.point.x - pad, e.point.y - pad], [e.point.x + pad, e.point.y + pad]];
    const v = map.queryRenderedFeatures(box, { layers: ["live-veh"] })[0];
    if (v) { vehiclePopup(Number(v.properties!.id), e.lngLat); return true; }
    const h = map.queryRenderedFeatures(box, { layers: ["live-hubs"] })[0];
    if (h) { hubPopup(String(h.properties!.id), e.lngLat); return true; }
    return false;
  }

  function vehiclePopup(id: number, at: maplibregl.LngLat) {
    const tr = plan!.trips[id];
    const p = tripPosition(tr, simT);
    const k = p?.k ?? 0;
    const tt = simT - k * DAY;
    const next = tr.kind === "carrier" ? null : tr.stops.find((s) => s.t > tt);
    const mode = p ? VEHICLE_MODES[p.mode] : "road";
    let rows = `<tr><td>Now</td><td>${esc(MODE_NAMES[mode])}</td></tr>
      <tr><td>On board</td><td>${fmtN(onboard(tr, simT, k))} pieces</td></tr>
      <tr><td>Trip</td><td>${clock(tr.t0).hm}–${clock(tr.t1).hm}</td></tr>`;
    if (next) rows += `<tr><td>Next: ${esc(next.place)}</td><td>${clock(next.t).hm} · ${next.action}</td></tr>`;
    if (tr.kind === "carrier") {
      const left = tr.dt!.filter((x) => x > tt).length;
      rows += `<tr><td>Stops left</td><td>${left} of ${tr.dt!.length} blocks</td></tr>`;
    }
    const canTrack = tr.kind !== "outbound";
    const pop = new maplibregl.Popup({ maxWidth: "320px" }).setLngLat(at).setHTML(`<div class="pop"><h4>${esc(TRIP_LABELS[tr.kind])}</h4>
      <div class="name">${esc(tr.label)}</div><table>${rows}</table>
      ${canTrack ? `<button class="pop-btn" data-act="track">Track a piece on board</button>` : ""}</div>`).addTo(map);
    pop.getElement().querySelector<HTMLButtonElement>("[data-act=track]")?.addEventListener("click", () => {
      pop.remove();
      const req: TrackRequest = { seed: seed++ };
      if (tr.kind === "carrier") req.carrierTrip = tr.id;
      else if (tr.kind === "inbound") req.gateway = tr.gateway;
      else if (tr.kind === "linehaul" || tr.kind === "hop") {
        const run = net!.runs.find((r) => r.id === tr.run);
        const baseIds = tr.kind === "hop" ? [tr.base!] : (run?.stops ?? []);
        const das = [...plan!.units.values()].filter((u) => baseIds.includes(u.base_id!) || baseIds.some((b) => plan!.bases.get(u.base_id!)?.hub === b));
        if (das.length) req.destDa = das[Math.floor(Math.random() * das.length)].id;
      } else if (tr.kind === "collection") {
        const run = net!.runs.find((r) => r.id === tr.run);
        const das = [...plan!.units.values()].filter((u) => run?.stops.includes(u.base_id!));
        if (das.length) req.originDa = das[Math.floor(Math.random() * das.length)].id;
      }
      trackNew(req);
    });
  }

  function hubPopup(id: string, at: maplibregl.LngLat) {
    const tw = windowT(simT);
    const pl = plan!.plants.find((p) => p.id === id);
    if (pl) {
      new maplibregl.Popup({ maxWidth: "320px" }).setLngLat(at).setHTML(`<div class="pop"><h4>Processing plant</h4><div class="name">${esc(pl.name)}</div>
        <table><tr><td>Pieces here now</td><td>${fmtN(plantInventory(plan!, pl, tw))}</td></tr>
        <tr><td>Most at once</td><td>${fmtN(Math.max(...pl.inventory))}</td></tr></table>
        <div class="foot">Arrivals minus departures over the day, plus the mail held over from the day before.</div></div>`).addTo(map);
      return;
    }
    const b = plan!.bases.get(id)!;
    const P = plan!.params;
    const pop = new maplibregl.Popup({ maxWidth: "320px" }).setLngLat(at).setHTML(`<div class="pop"><h4>Delivery base</h4><div class="name">${esc(b.name)}</div>
      <table><tr><td>Addresses served</td><td>${fmtN(b.addresses)}</td></tr>
      <tr><td>Pieces here now</td><td>${fmtN(baseInventory(b, tw, P))}</td></tr>
      <tr><td>Mail for delivery</td><td>${fmtN(b.volume)} / day</td></tr>
      <tr><td>Truck arrives</td><td>${clock(b.arrive).hm}${b.hub ? " (by floatplane / water taxi)" : ""}</td></tr>
      <tr><td>Carriers leave</td><td>${clock(b.start).hm}</td></tr>
      <tr><td>Evening pickup</td><td>${clock(b.pickup).hm} · ${fmtN(b.posted)} pieces</td></tr></table>
      ${deps.onOffice ? `<button class="pop-btn" data-act="office">Simulate this office's last mile</button>` : ""}</div>`).addTo(map);
    const btn = pop.getElement().querySelector<HTMLButtonElement>("[data-act=office]");
    if (btn) btn.onclick = () => { pop.remove(); deps.onOffice!(id); };
  }

  return { start, rebuild, syncProvince, handleClick, isActive: () => active };
}
