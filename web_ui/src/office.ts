// One office's last mile (Milestone 3): pick a delivery base on the map, route its fleet on real streets in the
// browser (solvers/constructive/lastmile.ts), price the day (metrics_evaluator/opex.ts) and play the vehicles back.

import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource, MapMouseEvent } from "maplibre-gl";
import type { Feature, FeatureCollection } from "geojson";
import { paramValue, type Scenario } from "../../core/scenario";
import type { DaDemand, LastMileIndex, LastMileInstanceRaw } from "../../core/lastmile";
import type { ProvinceAssets } from "../../core/provinces";
import { buildLastMileProblem, lastMileSolver, legOf, FLEET_LABELS, type LastMileProblem, type LastMileSolution, type FleetType } from "../../solvers/constructive/lastmile";
import type { SolverResult } from "../../core/solver";
import { opexFor, type Opex, type OpexId } from "../../metrics_evaluator/opex";

export interface OfficeDeps {
  map: maplibregl.Map;
  scenario(): Scenario;
  demand(): Map<string, DaDemand>;
  continuum(baseId: string): { costYear: number; hoursDay: number; addresses: number } | null;
  assets(): ProvinceAssets | null;
  provinceLabel(): string;
  renderControls(el: HTMLElement): void;
}

// fixed categorical order (validated with the dataviz palette checker, light mode); allowance takes the vehicle slot
const OPEX_COLORS: Record<OpexId, string> = { labour: "#3366B8", vehicle_fixed: "#D29A1C", allowance: "#D29A1C", energy: "#00927F",
  maintenance: "#B03A2E", office: "#9C6FD1", truck: "#E07B9A", boat: "#6B8E23" };
const ROUTE = "#3366B8", DELIVER = "#D29A1C", INK = "#2A343B";
const KIND_LABEL: Record<string, string> = { post_office: "Post office", depot: "Canada Post depot", deposit_centre: "Commercial deposit centre",
  processing_plant: "Processing plant", processing_plant_minor: "Mail processing plant" };

const nf = new Intl.NumberFormat("en-CA");
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const $ = (id: string) => document.getElementById(id)!;
const money = (x: number) => (Math.abs(x) >= 1e6 ? `$${(x / 1e6).toFixed(2)} M` : `$${nf.format(Math.round(x))}`);
const hm = (s: number) => { const m = Math.round(s / 60); return `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };
const dur = (s: number) => { const m = Math.round(s / 60); return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}` : `${m} min`; };

const plantName = (id: string) => (id.startsWith("plant_") ? `${id[6].toUpperCase()}${id.slice(7).replace(/_/g, " ")} plant` : id.replace(/_/g, " "));

// ---------- street paths on the office's graph ----------
class Streets {
  private adj: Array<Array<[number, number, number]>>; // to, seconds, edge index
  private cache = new Map<number, number[]>();
  constructor(private raw: LastMileInstanceRaw) {
    this.adj = raw.graph.nodes.map(() => []);
    raw.graph.edges.forEach((e, i) => this.adj[e[0]].push([e[1], e[2], i]));
  }
  /** edge indices of the quickest path a → b (graph nodes), or null */
  path(a: number, b: number): number[] | null {
    if (a < 0 || b < 0) return null;
    if (a === b) return [];
    const key = a * 100000 + b;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const n = this.adj.length;
    const dist = new Float64Array(n).fill(Infinity);
    const via = new Int32Array(n).fill(-1);
    const heap: Array<[number, number]> = [[0, a]];
    dist[a] = 0;
    while (heap.length) {
      // binary heap pop
      const top = heap[0];
      const last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break;
          [heap[i], heap[m]] = [heap[m], heap[i]];
          i = m;
        }
      }
      const [d, u] = top;
      if (d > dist[u]) continue;
      if (u === b) break;
      for (const [v, s, ei] of this.adj[u]) {
        const nd = d + s;
        if (nd < dist[v]) {
          dist[v] = nd;
          via[v] = ei;
          heap.push([nd, v]);
          let i = heap.length - 1;
          while (i > 0) {
            const p = (i - 1) >> 1;
            if (heap[p][0] <= heap[i][0]) break;
            [heap[p], heap[i]] = [heap[i], heap[p]];
            i = p;
          }
        }
      }
    }
    if (!isFinite(dist[b])) return null;
    const out: number[] = [];
    for (let v = b; v !== a; v = this.raw.graph.edges[via[v]][0]) out.push(via[v]);
    out.reverse();
    this.cache.set(key, out);
    return out;
  }
  /** lon/lat polyline with the cumulative share of travel time at each vertex */
  polyline(a: number, b: number, from: [number, number], to: [number, number]): { ll: number[][]; f: number[] } {
    const p = this.path(a, b);
    if (!p || !p.length) return { ll: [from, to], f: [0, 1] };
    const ll: number[][] = [];
    const sec: number[] = [];
    let t = 0;
    for (const ei of p) {
      const e = this.raw.graph.edges[ei];
      const flat = e[4];
      const k = flat.length / 2;
      // edge length along its vertices, to spread its seconds
      const seg: number[] = [0];
      for (let i = 1; i < k; i++) seg.push(seg[i - 1] + Math.hypot(flat[2 * i] - flat[2 * i - 2], (flat[2 * i + 1] - flat[2 * i - 1]) * 1.5));
      const L = seg[k - 1] || 1;
      for (let i = ll.length ? 1 : 0; i < k; i++) { ll.push([flat[2 * i], flat[2 * i + 1]]); sec.push(t + (e[2] * seg[i]) / L); }
      t += e[2];
    }
    return { ll, f: sec.map((s) => (t > 0 ? s / t : 0)) };
  }
}

// ---------- vehicle timelines ----------
interface Seg { t0: number; t1: number; kind: "office" | "drive" | "boat" | "deliver" | "close"; ll?: number[][]; f?: number[]; at?: number[]; stop?: number }
interface Timeline { segs: Seg[]; end: number; legs: Array<{ ll: number[][]; boat: boolean }> }

export function createOffice(deps: OfficeDeps) {
  const { map } = deps;
  const indexCache = new Map<string, LastMileIndex>();
  let index: LastMileIndex | null = null;
  let activeLastmileDir = "";
  const cache = new Map<string, LastMileInstanceRaw>();
  let raw: LastMileInstanceRaw | null = null;
  let P: LastMileProblem | null = null;
  let result: SolverResult<LastMileSolution> | null = null;
  let opex: Opex | null = null;
  let streets: Streets | null = null;
  let lines: Timeline[] = [];
  let active = false, picking = false, playing = true, solving = 0;
  let speed = 300, simT = 0, t0 = 0, t1 = 0, lastFrame = 0, lastStops = 0;
  let selected = -1;
  let hidden: string[] = [];
  let raf = 0;

  // ---------- map button ----------
  class OfficeControl implements maplibregl.IControl {
    private el?: HTMLDivElement;
    onAdd() {
      this.el = document.createElement("div");
      this.el.className = "maplibregl-ctrl maplibregl-ctrl-group office-ctrl";
      this.el.innerHTML = `<button type="button" title="Pick a post office or depot and simulate its delivery day">Simulate one office's last mile</button>`;
      this.el.querySelector("button")!.onclick = () => (picking ? stopPick() : startPick());
      return this.el;
    }
    onRemove() { this.el?.remove(); }
  }
  map.addControl(new OfficeControl(), "top-left");

  async function loadIndex(): Promise<LastMileIndex | null> {
    const a = deps.assets();
    if (!a) return null;
    const key = a.lastmile_index;
    if (!indexCache.has(key)) {
      const r = await fetch(`${import.meta.env.BASE_URL}${key}`);
      if (!r.ok) return null;
      indexCache.set(key, await r.json());
    }
    index = indexCache.get(key)!;
    activeLastmileDir = a.lastmile_dir;
    return index;
  }

  async function startPick() {
    const ix = await loadIndex();
    if (!ix) {
      hint(`Last-mile street routing is not yet loaded for ${deps.provinceLabel()} (awaiting StatCan 2021 DA/DB/GAF browser pack). Switch to BC to pick a delivery office.`);
      return;
    }
    picking = true;
    document.querySelector(".office-ctrl button")?.classList.add("on");
    const fcData: FeatureCollection = { type: "FeatureCollection", features: Object.entries(ix).map(([id, b]) => ({
      type: "Feature", properties: { id, name: b.name, addresses: b.addresses }, geometry: { type: "Point", coordinates: [b.lon, b.lat] } })) };
    if (!map.getSource("lm-bases")) {
      map.addSource("lm-bases", { type: "geojson", data: fcData });
      map.addLayer({ id: "lm-bases", type: "circle", source: "lm-bases", paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, ["interpolate", ["linear"], ["sqrt", ["get", "addresses"]], 10, 3, 120, 7],
          11, ["interpolate", ["linear"], ["sqrt", ["get", "addresses"]], 10, 6, 120, 13]],
        "circle-color": "#1A6B6D", "circle-opacity": 0.85, "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5 } });
      map.on("mouseenter", "lm-bases", () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", "lm-bases", () => (map.getCanvas().style.cursor = picking ? "crosshair" : ""));
    } else {
      (map.getSource("lm-bases") as GeoJSONSource).setData(fcData);
    }
    map.setLayoutProperty("lm-bases", "visibility", "visible");
    map.getCanvas().style.cursor = "crosshair";
    hint(`Click one of the ${Object.keys(ix).length} delivery offices in ${deps.provinceLabel()} (teal dots, sized by addresses served). Esc cancels.`);
  }
  function stopPick() {
    picking = false;
    document.querySelector(".office-ctrl button")?.classList.remove("on");
    if (map.getLayer("lm-bases")) map.setLayoutProperty("lm-bases", "visibility", "none");
    map.getCanvas().style.cursor = "";
    hint("");
  }
  function hint(text: string) {
    let el = document.getElementById("office-hint");
    if (!el) { el = document.createElement("div"); el.id = "office-hint"; el.className = "map-hint"; document.querySelector(".map-wrap")!.appendChild(el); }
    el.textContent = text;
    el.hidden = !text;
  }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && picking) stopPick(); });

  /** Office id at a facility coordinate (post offices, depots and plants that serve as delivery bases), or null. */
  async function officeAt(lon: number, lat: number): Promise<string | null> {
    const ix = await loadIndex();
    if (!ix) return null;
    let best: string | null = null, bd = 1e-6 * 2.5; // about 150 m
    for (const [id, b] of Object.entries(ix)) {
      const d = (b.lon - lon) ** 2 * 0.4 + (b.lat - lat) ** 2;
      if (d < bd) { bd = d; best = id; }
    }
    return best;
  }

  // ---------- open / solve ----------
  async function open(id: string) {
    stopPick();
    const ix = await loadIndex();
    if (!ix || !ix[id]) return;
    const url = `${import.meta.env.BASE_URL}${activeLastmileDir}/${id}.json`;
    if (!cache.has(url)) cache.set(url, await (await fetch(url)).json());
    raw = cache.get(url)!;
    streets = new Streets(raw);
    selected = -1;
    if (!active) {
      active = true;
      hidden = (map.getStyle().layers ?? []).filter((l: { id: string }) => l.id.startsWith("live-") && map.getLayoutProperty(l.id, "visibility") !== "none").map((l: { id: string }) => l.id);
      for (const l of hidden) map.setLayoutProperty(l, "visibility", "none");
      for (const id of ["timebar", "tracker"]) document.getElementById(id)?.classList.add("office-hide");
    }
    const sec = $("office-section");
    sec.hidden = false;
    sec.scrollIntoView({ behavior: "smooth", block: "start" });
    const xs = raw.stops.map((s) => s.lon).concat(raw.depot[0]), ys = raw.stops.map((s) => s.lat).concat(raw.depot[1]);
    map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 50, maxZoom: 14, duration: 900 });
    deps.renderControls($("office-controls"));
    await solve();
  }

  async function solve() {
    if (!raw) return;
    const my = ++solving;
    const s = deps.scenario();
    P = buildLastMileProblem(raw, deps.demand(), s);
    $("office-head").innerHTML = headHtml();
    $("office-status").textContent = `Routing ${P.stops.length} blocks on ${nf.format(raw.graph.edges.length)} street segments…`;
    const budget = paramValue<number>(s, "lastmile.solver_budget_ms");
    const res = await lastMileSolver.solve(P, { maxMs: budget, seed: 1 }, (r) => {
      if (my === solving && r.objective !== undefined) $("office-status").textContent = `Improving routes… ${money(r.objective)} a day after ${nf.format(r.iterations ?? 0)} moves`;
    });
    if (my !== solving) return; // a newer solve started
    result = res;
    const sol = res.solution;
    opex = opexFor(s, { routes: sol.routes, addresses: P.stops.reduce((a, x) => a + x.addresses, 0), piecesDay: P.stops.reduce((a, x) => a + x.pieces, 0),
      officeKind: raw.kind, officeCls: raw.office_cls, run: raw.run });
    buildTimelines();
    drawRoutes();
    for (const l of ["lm-routes", "lm-routes-boat"]) map.setPaintProperty(l, "line-opacity", ["case", ["==", ["get", "sel"], 1], 1, 0.55]);
    renderPanel();
    simT = t0;
    playing = true;
    if (!raf) raf = requestAnimationFrame(frame);
  }

  function buildTimelines() {
    const p = P!.p;
    const node = raw!.stop_node;
    const nodeLL = (m: number): [number, number] => {
      const g = node[m];
      return g >= 0 ? raw!.graph.nodes[g] : [P!.lonlat[2 * m], P!.lonlat[2 * m + 1]];
    };
    lines = result!.solution.routes.map((r) => {
      const segs: Seg[] = [];
      const legs: Timeline["legs"] = [];
      let t = p.startS;
      segs.push({ t0: t, t1: t + p.prepS, kind: "office", at: raw!.depot });
      t += p.prepS;
      let prev = 0;
      const go = (m: number) => {
        const [travelS, , boatKm] = legOf(P!, prev, m);
        const boat = boatKm > 0;
        const pl = boat ? { ll: [nodeLL(prev), nodeLL(m)], f: [0, 1] } : streets!.polyline(node[prev], node[m], nodeLL(prev), nodeLL(m));
        legs.push({ ll: pl.ll, boat });
        segs.push({ t0: t, t1: t + travelS, kind: boat ? "boat" : "drive", ll: pl.ll, f: pl.f });
        t += travelS;
        prev = m;
      };
      for (const id of r.stops) {
        const st = P!.stops[id];
        go(st.m);
        segs.push({ t0: t, t1: t + st.serviceS, kind: "deliver", at: nodeLL(st.m), stop: id });
        t += st.serviceS;
      }
      go(0);
      segs.push({ t0: t, t1: t + p.returnS, kind: "close", at: raw!.depot });
      t += p.returnS;
      return { segs, end: t, legs };
    });
    t0 = p.startS - 15 * 60;
    t1 = Math.max(p.startS + 3600, ...lines.map((l) => l.end)) + 15 * 60;
  }
  function where(l: Timeline, t: number): { ll: number[]; seg: Seg | null; done: boolean } {
    if (t < l.segs[0].t0) return { ll: raw!.depot, seg: null, done: false };
    for (const s of l.segs) {
      if (t > s.t1) continue;
      if (s.at) return { ll: s.at, seg: s, done: false };
      const u = s.t1 > s.t0 ? (t - s.t0) / (s.t1 - s.t0) : 1;
      const f = s.f!;
      let i = 1;
      while (i < f.length - 1 && f[i] < u) i++;
      const a = s.ll![i - 1], b = s.ll![i];
      const w = f[i] > f[i - 1] ? (u - f[i - 1]) / (f[i] - f[i - 1]) : 1;
      return { ll: [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w], seg: s, done: false };
    }
    return { ll: raw!.depot, seg: null, done: true };
  }

  // ---------- map layers ----------
  const fc = (features: Feature[]): FeatureCollection => ({ type: "FeatureCollection", features });
  function routesGeo(): FeatureCollection {
    return fc(lines.flatMap((l, r) => l.legs.map((g) => ({ type: "Feature" as const, properties: { r, sel: r === selected ? 1 : 0, boat: g.boat ? 1 : 0 }, geometry: { type: "LineString" as const, coordinates: g.ll } }))));
  }
  function stopsGeo(t: number): FeatureCollection {
    const doneAt = new Map<number, number>();
    const routeOf = new Map<number, number>();
    lines.forEach((l, r) => l.segs.forEach((s) => { if (s.kind === "deliver") { doneAt.set(s.stop!, s.t1); routeOf.set(s.stop!, r); } }));
    return fc(P!.stops.map((s) => ({ type: "Feature" as const, properties: { id: s.id, dw: s.addresses, done: (doneAt.get(s.id) ?? Infinity) <= t ? 1 : 0, sel: routeOf.get(s.id) === selected ? 1 : 0 },
      geometry: { type: "Point" as const, coordinates: [s.lon, s.lat] } })));
  }
  function vehGeo(t: number): FeatureCollection {
    return fc(lines.map((l, r) => {
      const w = where(l, t);
      const k = w.seg?.kind ?? (w.done ? "done" : "office");
      return { type: "Feature" as const, properties: { r, k, sel: r === selected ? 1 : 0, label: String(r + 1) }, geometry: { type: "Point" as const, coordinates: w.ll } };
    }));
  }
  function drawRoutes() {
    const empty = fc([]);
    if (!map.getSource("lm-routes")) {
      map.addSource("lm-routes", { type: "geojson", data: empty });
      map.addSource("lm-stops", { type: "geojson", data: empty });
      map.addSource("lm-veh", { type: "geojson", data: empty });
      map.addSource("lm-depot", { type: "geojson", data: empty });
      map.addLayer({ id: "lm-routes-case", type: "line", source: "lm-routes", filter: ["==", ["get", "sel"], 1], layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#ffffff", "line-width": 7 } });
      map.addLayer({ id: "lm-routes", type: "line", source: "lm-routes", filter: ["==", ["get", "boat"], 0], layout: { "line-cap": "round", "line-join": "round" }, paint: {
        "line-color": ROUTE, "line-width": ["case", ["==", ["get", "sel"], 1], 4, 2.2],
        "line-opacity": ["case", ["==", ["get", "sel"], 1], 1, 0.55] } });
      map.addLayer({ id: "lm-routes-boat", type: "line", source: "lm-routes", filter: ["==", ["get", "boat"], 1], paint: {
        "line-color": ROUTE, "line-width": ["case", ["==", ["get", "sel"], 1], 3, 1.8], "line-dasharray": [2, 2],
        "line-opacity": ["case", ["==", ["get", "sel"], 1], 1, 0.55] } });
      map.addLayer({ id: "lm-stops", type: "circle", source: "lm-stops", paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, ["interpolate", ["linear"], ["sqrt", ["get", "dw"]], 1, 2, 15, 5], 14, ["interpolate", ["linear"], ["sqrt", ["get", "dw"]], 1, 4, 15, 10]],
        "circle-color": ["case", ["==", ["get", "done"], 1], DELIVER, "#ffffff"],
        "circle-stroke-color": ["case", ["==", ["get", "sel"], 1], INK, "#8C7A52"], "circle-stroke-width": ["case", ["==", ["get", "sel"], 1], 2, 1] } });
      map.addLayer({ id: "lm-depot", type: "circle", source: "lm-depot", paint: { "circle-radius": 9, "circle-color": INK, "circle-stroke-color": "#ffffff", "circle-stroke-width": 2.5 } });
      map.addLayer({ id: "lm-veh", type: "circle", source: "lm-veh", filter: ["!=", ["get", "k"], "done"], paint: {
        "circle-radius": ["case", ["==", ["get", "sel"], 1], 9, 6.5],
        "circle-color": ["match", ["get", "k"], "deliver", DELIVER, "office", INK, "close", INK, ROUTE],
        "circle-stroke-color": "#ffffff", "circle-stroke-width": 2 } });
      map.addLayer({ id: "lm-veh-label", type: "symbol", source: "lm-veh", filter: ["all", ["!=", ["get", "k"], "done"], [">=", ["zoom"], 11]],
        layout: { "text-field": ["get", "label"], "text-size": 10, "text-font": ["Noto Sans Bold"], "text-allow-overlap": true, "text-ignore-placement": true },
        paint: { "text-color": "#ffffff" } });
      for (const l of ["lm-veh", "lm-routes", "lm-stops"]) {
        map.on("mouseenter", l, () => (map.getCanvas().style.cursor = "pointer"));
        map.on("mouseleave", l, () => (map.getCanvas().style.cursor = ""));
      }
    }
    for (const l of LAYERS) map.setLayoutProperty(l, "visibility", "visible");
    (map.getSource("lm-routes") as GeoJSONSource).setData(routesGeo());
    (map.getSource("lm-depot") as GeoJSONSource).setData(fc([{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: raw!.depot } }]));
    updateDynamic(true);
  }
  const LAYERS = ["lm-routes-case", "lm-routes", "lm-routes-boat", "lm-stops", "lm-depot", "lm-veh", "lm-veh-label"];

  function updateDynamic(stopsToo: boolean) {
    (map.getSource("lm-veh") as GeoJSONSource | undefined)?.setData(vehGeo(simT));
    if (stopsToo) (map.getSource("lm-stops") as GeoJSONSource | undefined)?.setData(stopsGeo(simT));
  }

  // ---------- frame loop ----------
  function frame(now: number) {
    raf = 0;
    if (!active) return;
    const dt = lastFrame ? Math.min(0.25, (now - lastFrame) / 1000) : 0;
    lastFrame = now;
    if (playing && lines.length) {
      simT += dt * speed;
      if (simT > t1) { simT = t1; playing = false; renderPlay(); }
    }
    if (now - lastStops > 400) { updateDynamic(true); renderClock(); lastStops = now; }
    else updateDynamic(false);
    raf = requestAnimationFrame(frame);
  }

  // ---------- panel ----------
  function headHtml() {
    const r = raw!;
    const ix = index![r.id];
    return `<div class="office-title"><div><div class="eyebrow">${esc(KIND_LABEL[r.kind] ?? r.kind)}</div><h2>${esc(r.name)}</h2></div>
      <button class="ghost" id="office-close">Close</button></div>
      <p class="note">${nf.format(ix.addresses)} addresses in ${ix.stops} census blocks (${ix.das} dissemination areas), supplied from the ${esc(plantName(r.plant))}
      ${r.run ? r.run.floatplane ? "by floatplane or water taxi" : `by a ${r.run.km} km truck run shared by ${r.run.stops} offices` : ""}.
      ${ix.unreached ? `${ix.unreached} blocks have no road from the office and are reached by boat.` : ""}</p>`;
  }

  function renderPanel() {
    const r = raw!, sol = result!.solution, o = opex!, p = P!.p;
    $("office-head").innerHTML = headHtml();
    $("office-close").onclick = close;
    const pieces = P!.stops.reduce((a, x) => a + x.pieces, 0), parcels = P!.stops.reduce((a, x) => a + x.parcels, 0);
    const walk = sol.routes.reduce((a, x) => a + x.walkKm, 0);
    $("office-status").textContent = "";
    $("office-kpis").innerHTML = [
      [String(sol.routes.length), `routes and vehicles (${esc(FLEET_LABELS[p.fleet as FleetType].toLowerCase())})`],
      [`${o.hours.toFixed(0)} h`, `carrier hours a day (${dur(p.prepS)} sorting at the office per route)`],
      [`${nf.format(Math.round(o.km))} km`, `driven a day${walk > 1 ? `, plus ${walk.toFixed(0)} km on foot` : ""}${o.boatKm > 0 ? `, ${o.boatKm.toFixed(0)} km by boat` : ""}`],
      [nf.format(Math.round(pieces)), `pieces a day, ${nf.format(Math.round(parcels))} of them parcels`],
      [money(o.totalDay), "operating cost per delivery day"],
      [money(o.totalYear), `per year (${o.daysPerYear} delivery days)`],
      [`$${o.perAddressYear.toFixed(0)}`, "per address per year"],
      [`$${o.perPiece.toFixed(2)}`, "per piece delivered"],
    ].map(([v, k]) => `<div class="stat"><div class="v">${v}</div><div class="k">${k}</div></div>`).join("");
    // opex: one stacked bar (hover for values) + the table, which is also the legend
    const tot = o.totalDay || 1;
    $("office-opex").innerHTML = `<div class="opex-bar">${o.lines.map((l) => `<span data-tip="${esc(l.label)}: ${money(l.day)} a day (${((100 * l.day) / tot).toFixed(0)}%)"
        style="flex:${l.day} 0 0;background:${OPEX_COLORS[l.id]}"></span>`).join("")}</div>
      <table class="opex"><thead><tr><th>Component</th><th>per day</th><th>per year</th><th>share</th></tr></thead><tbody>
      ${o.lines.map((l) => `<tr title="${esc(l.basis)}"><td><i class="dot" style="background:${OPEX_COLORS[l.id]}"></i>${esc(l.label)}<div class="why">${esc(l.basis)}</div></td>
        <td>${money(l.day)}</td><td>${money(l.year)}</td><td>${((100 * l.day) / tot).toFixed(0)}%</td></tr>`).join("")}
      <tr class="tot"><td>Total</td><td>${money(o.totalDay)}</td><td>${money(o.totalYear)}</td><td></td></tr></tbody></table>`;
    tooltip($("office-opex"));
    const cont = deps.continuum(r.id);
    const delivYear = o.deliveryDay * o.daysPerYear;
    $("office-compare").innerHTML = cont && cont.costYear > 0
      ? `Delivery alone (carriers and vehicles) costs <strong>${money(delivYear)}</strong> a year on these routes. The continuum formula in the cost model
         gives <strong>${money(cont.costYear)}</strong> for the same areas (${cont.hoursDay.toFixed(0)} carrier hours a day against ${o.hours.toFixed(0)} here):
         ${delivYear > cont.costYear ? `${((100 * (delivYear - cont.costYear)) / cont.costYear).toFixed(0)}% more` : `${((100 * (cont.costYear - delivYear)) / cont.costYear).toFixed(0)}% less`} with real streets, whole shifts and office time.`
      : "";
    renderFleet();
    const over = sol.routes.filter((x) => x.overShift);
    $("office-warn").innerHTML = over.length ? `<div class="callout">${over.length} route${over.length > 1 ? "s" : ""} cannot fit a ${p.shiftS / 3600} h shift even with a single block:
      ${over.length > 1 ? "those blocks are" : "that block is"} too far from this office (the office assignment uses straight-line distance). In practice a closer office or a contractor
      would serve ${over.length > 1 ? "them" : "it"}; ${over.length > 1 ? "they are" : "it is"} costed here as long shifts.</div>` : "";
    renderPlay();
    const res = result!;
    $("office-solver").innerHTML = `Solver <code>${lastMileSolver.id}</code>: savings construction ${money(sol.constructionCostDay)} a day, after local search
      ${money(sol.costDay)} (${(100 * (1 - sol.costDay / sol.constructionCostDay)).toFixed(1)}% better) · ${nf.format(res.iterations)} moves tried in
      ${(res.runtimeMs / 1000).toFixed(2)} s · no lower bound, so the gap to the best possible plan is unknown.`;
  }

  function renderFleet() {
    const sol = result!.solution, p = P!.p;
    const shiftH = p.shiftS / 3600;
    $("office-fleet").innerHTML = `<table class="fleet"><thead><tr><th>#</th><th>Blocks</th><th>Addr.</th><th>Shift used</th><th>km</th><th>Parcels</th><th>$/day</th></tr></thead><tbody>
      ${sol.routes.map((x, i) => `<tr data-r="${i}" class="${i === selected ? "on" : ""}"><td>${i + 1}</td><td>${x.stops.length}</td><td>${nf.format(Math.round(x.addresses))}</td>
        <td class="${x.overShift ? "over" : ""}"><span class="hbar" title="${dur(x.timeS)} of a ${shiftH} h shift: ${dur(p.prepS + p.returnS)} at the office, ${dur(x.travelS)} driving, ${dur(x.serviceS)} delivering"><i style="width:${Math.min(100, (100 * x.timeS) / p.shiftS)}%"></i></span>${(x.timeS / 3600).toFixed(1)} h</td>
        <td>${x.roadKm.toFixed(0)}${x.boatKm > 0 ? `<span class="why"> +${x.boatKm.toFixed(0)} boat</span>` : ""}</td><td>${Math.round(x.parcels)}</td><td>${money(x.costDay)}</td></tr>`).join("")}
      </tbody></table>`;
    $("office-fleet").querySelectorAll<HTMLTableRowElement>("tr[data-r]").forEach((tr) => (tr.onclick = () => select(Number(tr.dataset.r) === selected ? -1 : Number(tr.dataset.r))));
  }

  function select(r: number) {
    selected = r;
    (map.getSource("lm-routes") as GeoJSONSource).setData(routesGeo());
    for (const l of ["lm-routes", "lm-routes-boat"]) map.setPaintProperty(l, "line-opacity", ["case", ["==", ["get", "sel"], 1], 1, r >= 0 ? 0.18 : 0.55]);
    updateDynamic(true);
    renderFleet();
    if (r >= 0) {
      const ll = lines[r].legs.flatMap((g) => g.ll);
      const xs = ll.map((c) => c[0]), ys = ll.map((c) => c[1]);
      map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 60, maxZoom: 15, duration: 700 });
    }
  }

  function renderPlay() {
    const el = $("office-play");
    if (!el.dataset.ready) {
      el.dataset.ready = "1";
      el.innerHTML = `<button id="office-pp" class="ghost">Pause</button><input id="office-scrub" type="range" min="0" max="1000" value="0" aria-label="Time of day" />
        <span id="office-clock" class="clock"></span><select id="office-speed" aria-label="Playback speed"><option value="60">60×</option><option value="300" selected>300×</option><option value="1200">1200×</option></select>`;
      $("office-pp").onclick = () => { if (!playing && simT >= t1) simT = t0; playing = !playing; renderPlay(); };
      ($("office-scrub") as HTMLInputElement).oninput = (e) => { simT = t0 + ((t1 - t0) * Number((e.target as HTMLInputElement).value)) / 1000; updateDynamic(true); renderClock(); };
      ($("office-speed") as HTMLSelectElement).onchange = (e) => (speed = Number((e.target as HTMLSelectElement).value));
    }
    $("office-pp").textContent = playing ? "Pause" : simT >= t1 ? "Replay" : "Play";
    renderClock();
  }
  function renderClock() {
    if (!lines.length) return;
    ($("office-scrub") as HTMLInputElement).value = String(Math.round((1000 * (simT - t0)) / (t1 - t0)));
    const states = lines.map((l) => where(l, simT));
    const n = (k: string) => states.filter((s) => (s.seg?.kind ?? (s.done ? "done" : "office")) === k).length;
    const doneBlocks = lines.reduce((a, l) => a + l.segs.filter((s) => s.kind === "deliver" && s.t1 <= simT).length, 0);
    $("office-clock").textContent = hm(simT);
    $("office-now").innerHTML = `<span><i class="dot" style="background:${INK}"></i>At the office ${n("office") + n("close")}</span>
      <span><i class="dot" style="background:${ROUTE}"></i>Driving ${n("drive")}${n("boat") ? `, on the water ${n("boat")}` : ""}</span>
      <span><i class="dot" style="background:${DELIVER}"></i>Delivering ${n("deliver")}</span>
      <span>Finished ${n("done")}</span><span>Blocks served ${doneBlocks} / ${P!.stops.length}</span>`;
  }

  function tooltip(host: HTMLElement) {
    let tip = document.getElementById("office-tip");
    if (!tip) { tip = document.createElement("div"); tip.id = "office-tip"; tip.className = "office-tip"; document.body.appendChild(tip); }
    const t = tip;
    host.querySelectorAll<HTMLElement>("[data-tip]").forEach((el) => {
      el.onmousemove = (e) => { t.textContent = el.dataset.tip!; t.style.left = `${e.clientX + 12}px`; t.style.top = `${e.clientY + 12}px`; t.hidden = false; };
      el.onmouseleave = () => (t.hidden = true);
    });
  }

  // ---------- clicks ----------
  function handleClick(e: MapMouseEvent): boolean {
    const box: [maplibregl.PointLike, maplibregl.PointLike] = [[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]];
    if (picking) {
      const b = map.queryRenderedFeatures(box, { layers: ["lm-bases"] })[0];
      if (b) open(String(b.properties!.id));
      return true;
    }
    if (!active) return false;
    const v = map.queryRenderedFeatures(box, { layers: ["lm-veh"] })[0];
    if (v) { vehiclePopup(Number(v.properties!.r), e.lngLat); return true; }
    const s = map.queryRenderedFeatures(box, { layers: ["lm-stops"] })[0];
    if (s) { stopPopup(Number(s.properties!.id), e.lngLat); return true; }
    const r = map.queryRenderedFeatures(box, { layers: ["lm-routes", "lm-routes-boat"] })[0];
    if (r) { select(Number(r.properties!.r)); return true; }
    return false;
  }
  function vehiclePopup(r: number, at: maplibregl.LngLat) {
    const x = result!.solution.routes[r];
    const w = where(lines[r], simT);
    const k = w.seg?.kind ?? (w.done ? "done" : "office");
    const now = { office: "Sorting mail at the office", close: "Closing out at the office", drive: "Driving", boat: "On the water", done: "Finished for the day",
      deliver: w.seg?.stop !== undefined ? `Delivering block ${P!.stops[w.seg.stop].block} (${Math.round(P!.stops[w.seg.stop].addresses)} addresses)` : "Delivering" }[k];
    const served = lines[r].segs.filter((s) => s.kind === "deliver" && s.t1 <= simT).length;
    new maplibregl.Popup({ maxWidth: "300px" }).setLngLat(at).setHTML(`<div class="pop"><h4>Route ${r + 1}</h4><div class="name">${esc(now)}</div>
      <table><tr><td>Blocks served</td><td>${served} / ${x.stops.length}</td></tr><tr><td>Addresses</td><td>${nf.format(Math.round(x.addresses))}</td></tr>
      <tr><td>Shift</td><td>${hm(lines[r].segs[0].t0)}–${hm(lines[r].end)} (${dur(x.timeS)})</td></tr><tr><td>Driving</td><td>${x.roadKm.toFixed(0)} km, ${dur(x.travelS)}</td></tr>
      <tr><td>Parcels</td><td>${Math.round(x.parcels)}</td></tr><tr><td>Cost</td><td>${money(x.costDay)} a day</td></tr></table></div>`).addTo(map);
    select(r);
  }
  function stopPopup(id: number, at: maplibregl.LngLat) {
    const s = P!.stops[id];
    const r = result!.solution.routes.findIndex((x) => x.stops.includes(id));
    const modes = Object.entries(s.byMode).filter(([, v]) => v >= 0.5).map(([m, v]) => `${Math.round(v)} ${m.replace(/_/g, " ")}`).join(", ");
    const seg = lines[r]?.segs.find((g) => g.stop === id);
    new maplibregl.Popup({ maxWidth: "300px" }).setLngLat(at).setHTML(`<div class="pop"><h4>Census block ${esc(s.block)}${s.parts > 1 ? ` (part ${s.part + 1} of ${s.parts})` : ""}</h4>
      <div class="name">${Math.round(s.addresses)} addresses · route ${r + 1}</div>
      <table><tr><td>Delivered</td><td>${seg ? `${hm(seg.t0)}–${hm(seg.t1)}` : ""}</td></tr><tr><td>Time here</td><td>${dur(s.serviceS)}</td></tr>
      <tr><td>Pieces</td><td>${Math.round(s.pieces)} (${Math.round(s.parcels)} parcels)</td></tr><tr><td>Delivery points</td><td>${esc(modes)}</td></tr>
      ${s.walkKm > 0.05 ? `<tr><td>On foot</td><td>${s.walkKm.toFixed(1)} km</td></tr>` : ""}</table>
      <div class="foot">Time here = stops and compartments × stop times, parcels and pieces × handling times, plus the walk or drive inside the block (continuum estimate).</div></div>`).addTo(map);
  }

  function close() {
    active = false;
    solving++;
    for (const l of LAYERS) if (map.getLayer(l)) map.setLayoutProperty(l, "visibility", "none");
    for (const l of hidden) if (map.getLayer(l)) map.setLayoutProperty(l, "visibility", "visible");
    hidden = [];
    for (const id of ["timebar", "tracker"]) document.getElementById(id)?.classList.remove("office-hide");
    $("office-section").hidden = true;
    lines = [];
  }

  return {
    open, close, officeAt, handleClick,
    rebuild: () => { if (active) solve(); },
    isActive: () => active || picking,
  };
}
