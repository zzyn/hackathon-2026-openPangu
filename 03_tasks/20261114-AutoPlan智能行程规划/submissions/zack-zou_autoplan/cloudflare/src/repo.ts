/**
 * 面向规划器的查询接口，按 Python 版 code/db.py 的 Repo 移植。
 *
 * 数据库是 Cloudflare D1（即 SQLite，表结构与外键约束见 migrations/）。规划器是同步算法，
 * 因此每次请求先用 loadDataset() 把这几张小表（共约 800 行）一次读入内存，再由 Repo 提供
 * 与 Python 版相同的查询（排序与 SQL 的 ORDER BY 一致）。规划历史 plans 表直接读写 D1。
 */
import { routeKey } from "./amap.ts";
import type { RouteLeg, RouteMode, RouteTable } from "./amap.ts";
import { estimateRoute } from "./origins.ts";
import type { OriginCity } from "./origins.ts";
import { nearestFacilities } from "./osm.ts";
import type { Nearby, OsmFacility } from "./osm.ts";
import { compareText } from "./util.ts";

// ---------------------------------------------------------------- 表行（与 schema.sql 一一对应）

export type SourceRow = {
	id: string;
	kind: string;
	title: string;
	url: string;
	covers: string;
	note: string;
};

export type CityRow = {
	id: string;
	name: string;
	country: string;
	currency: string;
	lat: number;
	lng: number;
	origin_only: number;
	local_cuisines: string;
	taxi_base_fare: number;
	taxi_base_km: number;
	taxi_per_km: number;
	taxi_source: string;
	metro_tiers: string;
	metro_extra: number;
	metro_source: string;
};

export type HubRow = {
	id: string;
	city_id: string;
	name: string;
	kind: string;
	lat: number;
	lng: number;
};

export type PoiRow = {
	id: string;
	city_id: string;
	name: string;
	aliases: string;
	area: string;
	lat: number;
	lng: number;
	tags: string;
	indoor: number;
	rating: number;
	visit_min: number;
	open_time: string;
	close_time: string;
	last_entry: string;
	closed_weekdays: string;
	hours_note: string;
	hours_source: string;
	ticket_adult: number;
	ticket_senior: number;
	ticket_child: number;
	ticket_note: string;
	ticket_source: string;
	intensity: number;
	walk_m: number;
	stairs: number;
	walking_note: string;
	walking_source: string;
	wheelchair: number;
	accessible_toilet: number;
	aed: number;
	parking: number;
	elevator: number;
	rest_seats: number;
	access_note: string;
	access_source: string;
};

export type QueueRow = {
	poi_id: string;
	day_type: string;
	period: string;
	minutes: number;
	source: string;
};

export type RestaurantRow = {
	id: string;
	city_id: string;
	name: string;
	cuisine: string;
	lat: number;
	lng: number;
	open_time: string;
	close_time: string;
	avg_price: number;
	wheelchair: number;
	accessible_toilet: number;
	aed: number;
	parking: number;
	source: string;
};

export type HotelRow = {
	id: string;
	city_id: string;
	name: string;
	area: string;
	lat: number;
	lng: number;
	tier: string;
	rating: number;
	price_per_night: number;
	accessible_room: number;
	parking: number;
	aed: number;
	elevator: number;
	source: string;
};

export type WeatherRow = {
	city_id: string;
	date: string;
	condition: string;
	temp_min: number;
	temp_max: number;
	precip_prob: number;
	wind_level: number;
	source: string;
	/** 实时天气的抓取时间（ISO 8601）；样例行为 null，比对用的 Python 原始行没有这一列 */
	fetched_at?: string | null;
};

export type RouteRow = {
	id: string;
	from_city: string;
	to_city: string;
	mode: string;
	from_hub: string;
	to_hub: string;
	duration_min: number;
	tz_shift_min: number;
	price_adult: number;
	price_senior: number;
	price_child: number;
	currency: string;
	code_prefix: string;
	source: string;
};

export type DepartureRow = { route_id: string; direction: string; depart: string };

/** 各表的全部行（按 rowid 顺序）。 */
export type Dataset = {
	sources: Array<SourceRow>;
	cities: Array<CityRow>;
	hubs: Array<HubRow>;
	pois: Array<PoiRow>;
	poi_queue: Array<QueueRow>;
	restaurants: Array<RestaurantRow>;
	hotels: Array<HotelRow>;
	weather: Array<WeatherRow>;
	intercity_routes: Array<RouteRow>;
	intercity_departures: Array<DepartureRow>;
	/** 全国地级行政区（可选出发地，高德行政区域查询，仅 Cloudflare 版） */
	origin_cities?: Array<OriginCity>;
	/** 景点与餐厅周边的 AED / 无障碍厕所（OpenStreetMap，仅 Cloudflare 版） */
	osm_facilities?: Array<OsmFacility>;
};

export const SEED_TABLES = [
	"sources",
	"cities",
	"hubs",
	"pois",
	"poi_queue",
	"restaurants",
	"hotels",
	"weather",
	"intercity_routes",
	"intercity_departures",
] as const;
export const TABLES = [...SEED_TABLES, "plans"] as const;

// ---------------------------------------------------------------- 解码后的结构（与 Python Repo 返回的 dict 一致）

export type City = Omit<CityRow, "metro_tiers" | "local_cuisines"> & {
	metro_tiers: Array<[number, number]>;
	local_cuisines: Array<string>;
};

export type QueueTable = Partial<
	Record<"weekday" | "weekend", Partial<Record<"morning" | "midday" | "afternoon", number>>>
>;

export type Poi = Omit<
	PoiRow,
	| "aliases"
	| "tags"
	| "closed_weekdays"
	| "indoor"
	| "stairs"
	| "wheelchair"
	| "accessible_toilet"
	| "aed"
	| "parking"
	| "elevator"
	| "rest_seats"
> & {
	aliases: Array<string>;
	tags: Array<string>;
	closed_weekdays: Array<number>;
	indoor: boolean;
	stairs: boolean;
	wheelchair: boolean;
	accessible_toilet: boolean;
	aed: boolean;
	parking: boolean;
	elevator: boolean;
	rest_seats: boolean;
	queue: QueueTable;
	queue_source: string;
};

export type Route = {
	id: string;
	mode: string;
	duration_min: number;
	tz_shift_min: number;
	from_hub: HubRow;
	to_hub: HubRow;
	price: { adult: number; senior: number; child: number };
	currency: string;
	code_prefix: string;
	source: string;
	go_departures: Array<string>;
	back_departures: Array<string>;
	/** 估算线路（数据库没有收录班次时按距离估算，仅 Cloudflare 版） */
	estimated?: boolean;
	distance_km?: number;
};

function parseJsonArray<T>(text: string, guard: (v: unknown) => v is T): Array<T> {
	const value: unknown = JSON.parse(text);
	return Array.isArray(value) ? value.filter(guard) : [];
}
const isString = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number";
const isTier = (v: unknown): v is [number, number] =>
	Array.isArray(v) && v.length === 2 && typeof v[0] === "number" && typeof v[1] === "number";

function decodeCity(r: CityRow): City {
	return {
		...r,
		metro_tiers: parseJsonArray(r.metro_tiers, isTier),
		local_cuisines: parseJsonArray(r.local_cuisines, isString),
	};
}

function decodePoi(r: PoiRow, queue: QueueTable): Poi {
	return {
		...r,
		aliases: parseJsonArray(r.aliases, isString),
		tags: parseJsonArray(r.tags, isString),
		closed_weekdays: parseJsonArray(r.closed_weekdays, isNumber),
		indoor: Boolean(r.indoor),
		stairs: Boolean(r.stairs),
		wheelchair: Boolean(r.wheelchair),
		accessible_toilet: Boolean(r.accessible_toilet),
		aed: Boolean(r.aed),
		parking: Boolean(r.parking),
		elevator: Boolean(r.elevator),
		rest_seats: Boolean(r.rest_seats),
		queue,
		queue_source: "src_sample_queue",
	};
}

/** 只读查询（内存中），方法与 Python Repo 同名同序。 */
export class Repo {
	private readonly citiesSorted: Array<City>;
	private readonly citiesByRow: Array<City>;
	private readonly poisByCity = new Map<string, Array<Poi>>();
	private readonly poiById = new Map<string, Poi>();

	/**
	 * @param options.weatherFrom 只把该日期及以后的天气计入可用范围（线上为今天：数据库里还保留着过去日期的样例行）
	 * @param options.extendOrigins 允许全国城市作为出发地，并为未收录班次的线路估算城际交通（复现评测时关闭）
	 * @param options.osm 为每一站附上 OSM 周边设施（复现评测时关闭）
	 */
	constructor(
		readonly data: Dataset,
		private readonly options: { weatherFrom?: string; extendOrigins?: boolean; osm?: boolean } = {},
	) {
		this.citiesByRow = data.cities.map(decodeCity);
		this.citiesSorted = this.citiesByRow.toSorted(
			(a, b) => a.origin_only - b.origin_only || compareText(a.id, b.id),
		);
		const queues = new Map<string, QueueTable>();
		for (const q of data.poi_queue) {
			const table = queues.get(q.poi_id) ?? {};
			if ((q.day_type === "weekday" || q.day_type === "weekend") && isPeriod(q.period)) {
				table[q.day_type] = { ...table[q.day_type], [q.period]: q.minutes };
			}
			queues.set(q.poi_id, table);
		}
		for (const row of data.pois) {
			const poi = decodePoi(row, queues.get(row.id) ?? {});
			this.poiById.set(poi.id, poi);
			const list = this.poisByCity.get(poi.city_id) ?? [];
			list.push(poi);
			this.poisByCity.set(poi.city_id, list);
		}
		for (const [cityId, list] of this.poisByCity) {
			this.poisByCity.set(
				cityId,
				list.toSorted((a, b) => b.rating - a.rating || compareText(a.id, b.id)),
			);
		}
	}

	// ---------------------------------------------------------------- OSM 周边设施（仅 Cloudflare 版）

	/** 某地点 500 m 内最近的 AED 与无障碍厕所；未开启、城市没有数据或半径内没有记录时返回 undefined。 */
	nearby(cityId: string, at: { lat: number; lng: number }): Nearby | undefined {
		if (!this.options.osm) {
			return undefined;
		}
		const list = (this.data.osm_facilities ?? []).filter((f) => f.city_id === cityId);
		return list.length ? nearestFacilities(list, at) : undefined;
	}

	// ---------------------------------------------------------------- 路程矩阵（高德，仅 Cloudflare 版）
	private readonly routeTables = new Map<string, RouteTable>();

	/** 挂上某城市的真实路程矩阵；未挂载的城市（以及复现评测时）回退到估算。 */
	attachRoutes(cityId: string, table: RouteTable): void {
		this.routeTables.set(cityId, table);
	}

	hasRoutes(cityId: string): boolean {
		return this.routeTables.has(cityId);
	}

	routeLeg(cityId: string, mode: RouteMode, from: string, to: string): RouteLeg | undefined {
		return this.routeTables.get(cityId)?.get(routeKey(mode, from, to));
	}

	// ---------------------------------------------------------------- 城市
	cities(): Array<City> {
		return this.citiesSorted;
	}

	/** SELECT * FROM cities WHERE id = ? OR name = ?（取 rowid 最小的一条） */
	city(key: string): City | undefined {
		return this.citiesByRow.find((c) => c.id === key || c.name === key);
	}

	hubs(cityId: string): Array<HubRow> {
		return this.data.hubs
			.filter((h) => h.city_id === cityId)
			.toSorted((a, b) => compareText(a.id, b.id));
	}

	hub(hubId: string): HubRow | undefined {
		return this.data.hubs.find((h) => h.id === hubId);
	}

	// ---------------------------------------------------------------- 景点 / 餐厅 / 酒店 / 天气
	pois(cityId: string): Array<Poi> {
		return this.poisByCity.get(cityId) ?? [];
	}

	poi(poiId: string): Poi | undefined {
		return this.poiById.get(poiId);
	}

	restaurants(cityId: string): Array<RestaurantRow> {
		return this.data.restaurants
			.filter((r) => r.city_id === cityId)
			.toSorted((a, b) => compareText(a.id, b.id));
	}

	hotels(cityId: string): Array<HotelRow> {
		return this.data.hotels
			.filter((h) => h.city_id === cityId)
			.toSorted((a, b) => b.rating - a.rating);
	}

	hotel(hotelId: string): HotelRow | undefined {
		return this.data.hotels.find((h) => h.id === hotelId);
	}

	weather(cityId: string, date: string): WeatherRow | undefined {
		return this.data.weather.find((w) => w.city_id === cityId && w.date === date);
	}

	weatherRange(): [string, string] {
		const from = this.options.weatherFrom ?? "";
		const dates = this.data.weather
			.map((w) => w.date)
			.filter((d) => d >= from)
			.toSorted(compareText);
		return [dates[0] ?? "", dates.at(-1) ?? ""];
	}

	// ---------------------------------------------------------------- 城际交通
	/** a→b 的城际线路（双向存储：库中 b→a 的线路以 inbound/outbound 互换的方式返回）。 */
	// ---------------------------------------------------------------- 扩充的出发地（仅 Cloudflare 版）
	/** 按 id、简称或全称查找全国城市；与数据库城市同名时以数据库为准（返回 undefined）。 */
	originCity(key: string): OriginCity | undefined {
		if (!this.options.extendOrigins || this.city(key)) {
			return undefined;
		}
		return this.data.origin_cities?.find(
			(o) => o.id === key || o.name === key || o.full_name === key,
		);
	}

	/** 可选出发地（不含数据库已有的城市），按省份、行政区划代码排序。 */
	originCities(): Array<OriginCity> {
		if (!this.options.extendOrigins) {
			return [];
		}
		const known = new Set(this.citiesByRow.map((c) => c.name));
		return (this.data.origin_cities ?? [])
			.filter((o) => !known.has(o.name))
			.toSorted((a, b) => compareText(a.adcode, b.adcode));
	}

	/** 数据库没有收录班次时的估算线路；未开启扩充或出发地未知时返回 undefined。 */
	estimatedRoute(originKey: string, cityId: string): Route | undefined {
		if (!this.options.extendOrigins) {
			return undefined;
		}
		const city = this.city(cityId);
		const origin = this.city(originKey) ?? this.originCity(originKey);
		return city && origin && origin.id !== city.id
			? estimateRoute(origin, city, this.hubs(city.id))
			: undefined;
	}

	routes(a: string, b: string): Array<Route> {
		const rows = this.data.intercity_routes
			.filter(
				(r) => (r.from_city === a && r.to_city === b) || (r.from_city === b && r.to_city === a),
			)
			.toSorted((x, y) => x.duration_min - y.duration_min);
		const out: Array<Route> = [];
		for (const r of rows) {
			const forward = r.from_city === a;
			const deps = this.data.intercity_departures
				.filter((d) => d.route_id === r.id)
				.toSorted((x, y) => compareText(x.depart, y.depart));
			const fromHub = this.hub(forward ? r.from_hub : r.to_hub);
			const toHub = this.hub(forward ? r.to_hub : r.from_hub);
			if (!fromHub || !toHub) {
				continue;
			}
			out.push({
				id: r.id,
				mode: r.mode,
				duration_min: r.duration_min,
				tz_shift_min: forward ? r.tz_shift_min : -r.tz_shift_min || 0, // 避免 -0（Python 整数没有负零）
				from_hub: fromHub,
				to_hub: toHub,
				price: { adult: r.price_adult, senior: r.price_senior, child: r.price_child },
				currency: r.currency,
				code_prefix: r.code_prefix,
				source: r.source,
				go_departures: deps
					.filter((d) => d.direction === (forward ? "outbound" : "inbound"))
					.map((d) => d.depart),
				back_departures: deps
					.filter((d) => d.direction === (forward ? "inbound" : "outbound"))
					.map((d) => d.depart),
			});
		}
		return out;
	}

	// ---------------------------------------------------------------- 来源
	sources(ids?: Array<string>): Array<SourceRow> {
		const wanted = ids ? new Set(ids) : undefined;
		return this.data.sources
			.filter((s) => !wanted || wanted.has(s.id))
			.toSorted((a, b) => compareText(a.kind, b.kind) || compareText(a.id, b.id));
	}
}

function isPeriod(p: string): p is "morning" | "midday" | "afternoon" {
	return p === "morning" || p === "midday" || p === "afternoon";
}

// ---------------------------------------------------------------- D1

/** 一次往返读出全部种子表（D1 batch），每次请求调用一次。 */
export async function loadDataset(db: D1Database): Promise<Dataset> {
	const results = await db.batch(
		[...SEED_TABLES, "origin_cities", "osm_facilities"].map((t) =>
			db.prepare(`SELECT * FROM ${t} ORDER BY rowid`),
		),
	);
	const rows = (i: number) => results[i]?.results ?? [];
	return {
		sources: rows(0).filter(isRow<SourceRow>),
		cities: rows(1).filter(isRow<CityRow>),
		hubs: rows(2).filter(isRow<HubRow>),
		pois: rows(3).filter(isRow<PoiRow>),
		poi_queue: rows(4).filter(isRow<QueueRow>),
		restaurants: rows(5).filter(isRow<RestaurantRow>),
		hotels: rows(6).filter(isRow<HotelRow>),
		// 样例行没有抓取时间：去掉值为 null 的 fetched_at，使其与 Python 版的天气行结构一致
		weather: rows(7)
			.filter(isRow<WeatherRow>)
			.map(withoutNullFetchedAt),
		intercity_routes: rows(8).filter(isRow<RouteRow>),
		intercity_departures: rows(9).filter(isRow<DepartureRow>),
		origin_cities: rows(10).filter(isRow<OriginCity>),
		osm_facilities: rows(11).filter(isRow<OsmFacility>),
	};
}

function withoutNullFetchedAt(row: WeatherRow): WeatherRow {
	if (row.fetched_at !== null && row.fetched_at !== undefined) {
		return row;
	}
	const { fetched_at: _unused, ...rest } = row;
	return rest;
}

/** D1 返回的行与 schema 一致（表结构由迁移保证），这里只确认是对象。 */
function isRow<T>(value: unknown): value is T {
	return typeof value === "object" && value !== null;
}

export type PlanSummary = {
	id: number;
	created_at: string;
	text: string;
	mode: string;
	city: string | null;
	title: string;
};

export async function savePlan(
	db: D1Database,
	record: {
		text: string;
		mode: string;
		city: string | null;
		title: string;
		request: unknown;
		plan: unknown;
		answer: string;
		audit: unknown;
	},
): Promise<number | null> {
	const result = await db
		.prepare(
			"INSERT INTO plans (text, mode, city, title, request_json, plan_json, answer, audit_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		)
		.bind(
			record.text,
			record.mode,
			record.city,
			record.title,
			JSON.stringify(record.request),
			JSON.stringify(record.plan),
			record.answer,
			JSON.stringify(record.audit),
		)
		.run();
	const id = result.meta.last_row_id;
	return typeof id === "number" ? id : null;
}

export async function listPlans(
	db: D1Database,
	limit = 30,
): Promise<Array<Record<string, unknown>>> {
	const { results } = await db
		.prepare("SELECT id, created_at, text, mode, city, title FROM plans ORDER BY id DESC LIMIT ?")
		.bind(limit)
		.all();
	return results;
}

export async function getPlan(
	db: D1Database,
	planId: number,
): Promise<Record<string, unknown> | null> {
	const row = await db.prepare("SELECT * FROM plans WHERE id = ?").bind(planId).first();
	if (!row) {
		return null;
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(row)) {
		if (k.endsWith("_json") && typeof v === "string") {
			const parsed: unknown = JSON.parse(v);
			out[k.slice(0, -"_json".length)] = parsed;
		} else {
			out[k] = v;
		}
	}
	return out;
}

export async function tableStats(db: D1Database): Promise<Record<string, number>> {
	const results = await db.batch(TABLES.map((t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`)));
	const stats: Record<string, number> = {};
	TABLES.forEach((t, i) => {
		const n = results[i]?.results[0];
		stats[t] = typeof n === "object" && n !== null && "n" in n && typeof n.n === "number" ? n.n : 0;
	});
	return stats;
}

export async function tableRows(
	db: D1Database,
	name: string,
	limit: number,
): Promise<Array<Record<string, unknown>>> {
	const table = TABLES.find((t) => t === name);
	if (!table) {
		throw new RangeError(`未知表：${name}`);
	}
	const { results } = await db.prepare(`SELECT * FROM ${table} LIMIT ?`).bind(limit).all();
	return results;
}
