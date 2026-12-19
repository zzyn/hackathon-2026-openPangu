// 与 Python 后端 planner.py / tools.py 输出结构对应

export type NeedKey = "mobility" | "wheelchair" | "aed" | "accessible_toilet" | "parking";
export type Pace = "relaxed" | "normal" | "packed";
export type Transport = "public" | "taxi" | "drive";

export interface Party {
  adults: number;
  seniors: number;
  children: number;
}

export interface TripRequest {
  text: string;
  today: string;
  city: string | null;
  city_name: string | null;
  origin: string | null;
  origin_name: string | null;
  date: string | null;
  weekday?: string;
  days: number;
  start_time: string;
  end_time: string;
  party: Party;
  group_size: number;
  needs: Record<NeedKey, boolean>;
  needs_active: string[];
  transport: Transport;
  transport_label: string;
  pace: Pace;
  pace_label: string;
  interests: string[];
  must_visit: string[];
  avoid: string[];
  notes: string[];
  missing: string[];
  intent?: "plan" | "search";
  lunch_at?: string | null;
  local_food?: boolean;
  infant_nap?: boolean;
  rain_expected?: boolean;
  want_hotel?: boolean;
  hotel_by?: string | null;
  depart_at?: string | null;
  depart_kind?: "rail" | "air" | null;
}

export interface NeedFlag {
  need: NeedKey;
  label: string;
  ok: boolean;
  detail?: string;
}

/** OSM 周边 500 m 内最近的设施（Cloudflare 版，仅东京等已接入城市，有记录时才出现） */
export interface NearbyFacility {
  name: string;
  distance_m: number;
  lat: number;
  lng: number;
}
export type Nearby = Partial<Record<"aed" | "accessible_toilet", NearbyFacility>> & { radius_m: number };

export interface Weather {
  city_id: string;
  date: string;
  condition: string;
  temp_min: number;
  temp_max: number;
  precip_prob: number;
  wind_level: number;
  source: string;
  /** 实时天气的抓取时间（Cloudflare 版），样例为空 */
  fetched_at?: string | null;
}

export interface TravelItem {
  type: "travel";
  mode: "walk" | "taxi" | "metro" | "drive";
  from: string;
  to: string;
  depart: string;
  arrive: string;
  minutes: number;
  distance_m: number;
  walk_m: number;
  cost: number;
  currency: string;
  formula: string;
  path: [number, number][];
}

export interface StopItem {
  type: "stop";
  poi_id: string;
  name: string;
  area: string;
  lat: number;
  lng: number;
  tags: string[];
  indoor: boolean;
  queue_start: string;
  queue_min: number;
  queue_label: string;
  start: string;
  end: string;
  visit_min: number;
  hours: { open: string; close: string; last_entry: string; note: string };
  ticket: { total: number; currency: string; formula: string; note: string };
  walking: { intensity: number; walk_m: number; stairs: boolean; note: string };
  access: Record<"wheelchair" | "accessible_toilet" | "aed" | "parking" | "elevator" | "rest_seats", boolean> & {
    note: string;
  };
  need_flags: NeedFlag[];
  nearby?: Nearby;
  why: string[];
  warnings: string[];
  sources: Record<"hours" | "ticket" | "queue" | "walking" | "access", string>;
}

export interface MealItem {
  type: "meal";
  label: string;
  start: string;
  end: string;
  name: string;
  restaurant_id: string | null;
  cuisine?: string;
  local?: boolean;
  lat?: number;
  lng?: number;
  cost: number;
  currency: string;
  formula: string;
  need_flags: NeedFlag[];
  nearby?: Nearby;
  warnings: string[];
  source?: string;
}

export interface RestItem {
  type: "rest";
  start: string;
  end: string;
  minutes: number;
  where: string;
  reason: string;
}

export interface WaitItem {
  type: "wait";
  start: string;
  end: string;
  minutes: number;
  reason: string;
}

export interface IntercityItem {
  type: "intercity";
  direction: "go" | "back";
  mode: string;
  code: string;
  date: string;
  from: string;
  to: string;
  depart: string;
  arrive: string;
  duration_min: number;
  tz_shift_min: number;
  cost: number;
  currency: string;
  formula: string;
  source: string;
  path: [number, number][];
  hub_kind: "rail" | "air";
}

export interface DepartItem {
  type: "depart";
  time: string;
  kind: "rail" | "air";
  hub: string;
  lat: number;
  lng: number;
  note: string;
}

export type PlanItem = TravelItem | StopItem | MealItem | RestItem | WaitItem | IntercityItem | DepartItem;

export interface PlacePoint {
  name: string;
  lat: number;
  lng: number;
  kind: string;
  ref: string | null;
  time: string;
}

export interface DayPlan {
  index: number;
  date: string;
  weekday: string;
  weather: Weather | null;
  start: PlacePoint;
  end: PlacePoint;
  items: PlanItem[];
  stats: { stops: number; walk_m: number; travel_min: number; queue_min: number };
}

export interface CostLine {
  category: string;
  label: string;
  amount: number;
  currency: string;
  formula: string;
}

export interface Plan {
  title: string;
  city: { id: string; name: string; country: string; currency: string; lat: number; lng: number };
  days: DayPlan[];
  hotel: null | {
    id: string;
    name: string;
    area: string;
    tier: string;
    rating: number;
    lat: number;
    lng: number;
    price_per_night: number;
    rooms: number;
    nights: number;
    cost: number;
    currency: string;
    formula: string;
    access: Record<"accessible_room" | "parking" | "aed" | "elevator", boolean>;
    missing: string[];
    source: string;
  };
  intercity: null | { go: IntercityItem | null; back: IntercityItem | null; day_trip: boolean };
  cost: {
    lines: CostLine[];
    totals: Record<string, number>;
    by_category: Record<string, Record<string, number>>;
    per_person: Record<string, number>;
  };
  needs_coverage: { need: NeedKey; label: string; covered: number; total: number; missing: string[] }[];
  excluded: { id: string; name: string; reasons: string[] }[];
  warnings: string[];
  notes: string[];
  sources_used: string[];
  request: TripRequest;
}

export interface Audit {
  checked: number;
  verified: number;
  unverified: string[];
  ok: boolean;
  plan_checks: null | { checks: number; passed: number; failures: string[]; ok: boolean };
}

export interface Source {
  id: string;
  /** api：按需从外部接口获取的实时数据（Cloudflare 版的 Open-Meteo 天气） */
  kind: "official" | "sample" | "constant" | "api";
  title: string;
  url: string;
  covers: string;
  note: string;
}

export interface Meta {
  examples: { text: string; label: string }[];
  maxInputLen: number;
  today: string;
  hasApiKey: boolean;
  model: string;
  /** 模型全称与简称，由后端告知（openPangu 或 Cloudflare Workers AI）；旧版后端没有这两个字段 */
  modelLabel?: string;
  modelShort?: string;
  thinkingDefault: boolean;
  cities: { id: string; name: string; country: string; currency: string; originOnly: boolean }[];
  needs: Record<NeedKey, string>;
  paces: Record<Pace, string>;
  transports: Record<Transport, string>;
  weatherRange: [string, string];
  /** 扩充的全国出发地（Cloudflare 版，高德行政区域查询）；旧版后端没有这个字段 */
  originCities?: { id: string; name: string; province: string }[];
}

export type StreamEvent =
  | { type: "round"; index: number }
  | { type: "reasoning"; delta: string }
  | { type: "content"; delta: string }
  | { type: "retry"; message: string }
  | { type: "tool_call"; name: string; arguments: Record<string, unknown> }
  | { type: "tool_result"; name: string; result: Record<string, unknown> }
  | {
      type: "final";
      answer: string;
      plan: Plan | null;
      request: TripRequest | null;
      audit: Audit;
      toolCalls: string[];
      mode: "agent" | "offline";
      planId: number | null;
    }
  | { type: "error"; message: string };

export type FinalEvent = Extract<StreamEvent, { type: "final" }>;
