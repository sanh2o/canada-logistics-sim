// "Methods" text for the Assumptions & Methods drawer, one entry per module that has run.
// Numbers are never written here: they come from the scenario (parameters) or the build manifest (measured).

import { METHOD_TEXT as DEMAND } from "../../demand_model/baseline";
import { METHOD_TEXT as COST } from "../../solvers/analytical/continuum";
import { METHOD_TEXT as FULL } from "../../solvers/analytical/fullcost";
import { METHOD_TEXT as FLOW } from "../../simulation/flowsim";
import { METHOD_TEXT as LASTMILE } from "../../solvers/constructive/lastmile";

export interface MethodBlock {
  module: string;
  title: string;
  steps: string[];
  formulas?: string[];
  limits?: string[];
}

export const METHODS: MethodBlock[] = [
  {
    module: "data_pipeline",
    title: "Data pipeline",
    steps: [
      "fetch.py downloads each source in data_pipeline/manifest.json and records its size, SHA-256 and fetch time (see Data sources).",
      "Census units come from BC-hosted copies of Statistics Canada products, because statcan.gc.ca serves a browser-only challenge to scripts.",
      "extract_osm.py reads the Geofabrik BC extract in one pass with pyosmium: highway ways of the kept classes, railway=rail and yard ways, route=ferry ways, and postal and rail-freight sites (nodes, or the centroid of tagged ways).",
      "Rail comes from the NRCan National Railway Network (track-level operator and subdivision), not OSM, whose operator tags are patchy.",
      "build_units.py joins dissemination-block counts to national StatCan 2021 DA/DB/GAF archives (or DataBC fallback for BC) and filters by region.provinces / region.census_divisions.",
      "export_web.py simplifies layers in the scenario's analysis CRS (region.crs_analysis: EPSG:3347 Statistics Canada Lambert for Pan-Canada, or EPSG:3005 BC Albers for BC-only scenarios), writes national_fsa.geojson (all 1,643 Canadian FSAs) and provinces.json, and stores per-province live-flow and last-mile artifacts under data/provinces/<CODE>/ for on-demand loading.",
    ],
  },
  {
    module: "spatial units",
    title: "Spatial units and settlement classes",
    steps: [
      "Finest unit: 2021 dissemination block (a city block or rural equivalent), with population, private dwellings and land area.",
      "Display unit: dissemination area (DA, about 400–700 people), the sum of its blocks.",
      "Settlement class uses Statistics Canada's own definitions from the Geographic Attribute File, not thresholds of ours: population centre size, and for rural areas, metropolitan influence.",
      "A DA takes the class holding most of its dwellings (most of its population if it has no dwellings).",
      "Postal unit: forward sortation area (FSA), the first three characters of a postal code, from Statistics Canada's 2021 cartographic FSA boundary file (it approximates Canada Post's own areas, which are not published as open data). A 0 as the second character marks a rural FSA.",
      "Each dissemination block goes to the FSA containing its representative point. That file stops at the shoreline, so blocks whose point lies just offshore (piers, foreshore, islets) go to the nearest FSA. FSA totals therefore equal the region totals.",
      "FSAs that cross the region boundary are clipped to it, and only blocks inside the region are counted; their popup says what share of the FSA is shown.",
    ],
    formulas: [
      "large urban   population centre ≥ 100,000",
      "medium urban  population centre 30,000–99,999",
      "small urban   population centre 1,000–29,999",
      "rural, metro  rural area in a CMA/CA or a strong/moderate metropolitan influence zone",
      "rural, remote rural area with weak or no metropolitan influence",
    ],
  },
  { module: "demand_model", title: DEMAND.title, steps: [], formulas: DEMAND.formulas, limits: DEMAND.limits },
  { module: "solvers/analytical", title: COST.title, steps: [], formulas: COST.formulas, limits: COST.limits },
  { module: "solvers/analytical", title: FULL.title, steps: [], formulas: FULL.formulas, limits: FULL.limits },
  { module: "simulation", title: FLOW.title, steps: [FLOW.summary, ...FLOW.steps], limits: FLOW.limits },
  { module: "solvers/constructive + metrics_evaluator", title: LASTMILE.title, steps: [], formulas: LASTMILE.formulas, limits: LASTMILE.limits },
  {
    module: "network_graph",
    title: "Road, rail and ferry skeleton",
    steps: [
      "Map shows motorway, trunk, primary and secondary roads; the full kept-class set is stored for Milestone 3 routing.",
      "Speeds: OSM maxspeed where tagged, otherwise the default for the road class (Network tab). Not used for any result yet.",
      "Rail: NRCan National Railway Network, operational main-line tracks and rail-barge routes, coloured by the operator NRCan records for each track (CN, CPKC, other). NRCan still names CPKC 'Canadian Pacific'. CN and CPKC each keep their own line through the Fraser Canyon. SkyTrain is left out (passenger transit). Rail yards come from OSM and are listed as facilities.",
      "Ferries: OSM route=ferry; DataBC ferry terminals are drawn as facilities.",
    ],
    limits: ["Not used for routing yet: the cost model uses straight-line distances times a circuity factor until Milestone 3."],
  },
  {
    module: "facilities",
    title: "Facilities",
    steps: [
      "Post offices, parcel lockers, post depots and post boxes from OSM amenity tags.",
      "Community mailboxes: OSM amenity=letter_box, the tag Canadian mappers use for them. Coverage is very sparse, so these are examples, not a census.",
      "Rail yards and intermodal terminals from OSM railway=yard, landuse=railway and industrial=* tags.",
      "Named sites: OSM features whose name or operator mentions Canada Post, intermodal, processing or logistics park.",
      "Canada Post seed list (data_pipeline/seeds/facilities.csv), one source per row: the processing plants named on Canada Post's processing-facilities and induction pages; smaller mail processing plants and commercial deposit centres from Canada Post lists of 2014 and 2022; Canada Post depots mapped in OSM. Each row records how current its evidence is and how it was located (OSM feature, street address, or approximate).",
      "Each FSA's processing plant comes from Canada Post's processing-facilities table (data_pipeline/seeds/fsa_plant.csv). Yukon is served from Edmonton.",
    ],
    limits: [
      "OSM coverage of postal sites is incomplete. Canada Post publishes no full list of depots; the seed list has 12 confirmed depots, mostly in the Lower Mainland, against 423 letter carrier depots nationally. Where no depot is known, the cost model will use the nearest deposit centre or post office, labelled as an estimate.",
      "Community mailbox coverage is not in open data; their share of addresses is a policy parameter from Milestone 2.",
    ],
  },
];
