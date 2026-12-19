/**
 * 确定性行程规划器：多站点 + 时间窗 + 天气 + 交通 + 住宿 + 特殊人群约束。
 * 按 Python 版 code/planner.py 逐个方法移植，数值舍入与文字格式与 Python 一致。
 *
 * 输出中的每个数字要么直接来自数据库（开放时间、票价、排队、步行距离、天气、酒店、班次），
 * 要么由本文件顶部的模型常量按公式算出（交通耗时、车费），并在结果里附带公式与来源 ID。
 * 模型只负责理解需求、调整参数和讲解，不产生任何数字。
 */
import { ROUTE_SOURCE, centerKey } from "./amap.ts";
import { ESTIMATE_SOURCE } from "./origins.ts";
import { OSM_SOURCE } from "./osm.ts";
import type { Nearby } from "./osm.ts";
import type { RouteLeg, RouteMode } from "./amap.ts";
import type {
	City,
	HotelRow,
	HubRow,
	Poi,
	Repo,
	RestaurantRow,
	Route,
	WeatherRow,
} from "./repo.ts";
import { NEED_KEYS, NEED_LABELS, groupSize, requestToDict } from "./request-parser.ts";
import type { NeedKey, TripRequest } from "./request-parser.ts";
import {
	WEEKDAY_CN,
	addDays,
	compareText,
	fixed1,
	fmtG,
	isoDate,
	parseIsoDate,
	pyRound,
	pyRound1,
	pyRoundTens,
	uniq,
	weekday,
} from "./util.ts";

// ---------------------------------------------------------------- 模型常量（来源：src_model_constants）
const CONSTANTS_SOURCE = "src_model_constants";
const DETOUR = 1.3; // 直线距离 → 实际路程的绕行系数
const WALK_KMH = 4.5; // 常规步速
const SLOW_WALK_KMH = 3; // 行动不便 / 轮椅步速
const TAXI_KMH = 22;
const TAXI_WAIT_MIN = 6; // 市区打车平均车速、等车时间
const METRO_KMH = 30;
const METRO_ACCESS_MIN = 12; // 地铁平均速度、进出站与候车
const METRO_ACCESS_WALK_M = 400; // 每段地铁换乘/进出站的步行距离
const DRIVE_KMH = 22;
const PARK_MIN = 10; // 自驾平均车速、找车位停车
const WALK_MAX_M = { normal: 1200, mobility: 400, wheelchair: 600 }; // 超过则改乘交通工具
const WALK_BUDGET_M = { normal: 12_000, mobility: 4000 }; // 单日步行量提醒阈值
const TAXI_SEATS = 4;
const REST_MIN = 15; // 行动不便 / 老人每站后休息
const MEAL_MIN = 60;
const NAP_MIN = 45; // 婴儿午睡
const LUGGAGE_MIN = 20; // 回酒店取行李、退房
const LUNCH_FROM = "11:15";
const LUNCH_LATEST = "14:00";
const DINNER_FROM = "17:30";
const MAX_STOPS = { relaxed: 3, normal: 4, packed: 6 };
const PACE_FACTOR = { relaxed: 1.15, normal: 1, packed: 0.85 };
const MOBILITY_FACTOR = 1.2; // 行动不便时游览时长放宽
const HUB_EXIT_MIN: Record<string, number> = { rail: 15, air: 45 }; // 到达后出站
const HUB_CHECKIN_MIN: Record<string, number> = { rail: 30, air: 120 }; // 出发前到站
const DAY_TRIP_MAX_MIN = 150; // 单程不超过该时长才视为可当天往返
const CURRENCY_UNIT: Record<string, string> = { CNY: "元", JPY: "日元" };

const SOFT_NEEDS = ["aed", "accessible_toilet"] as const; // 候选不足时可放宽，但会在路线中标红

export function toMin(t: string): number {
	const [h = "0", m = "0"] = t.split(":");
	return Number(h) * 60 + Number(m);
}

export function fmt(minutes: number): string {
	const m = pyRound(minutes);
	return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(((m % 60) + 60) % 60).padStart(2, "0")}`;
}

type LatLng = { lat: number; lng: number };

const rad = (d: number) => (d * Math.PI) / 180;

export function haversineKm(a: LatLng, b: LatLng): number {
	const [lat1, lng1, lat2, lng2] = [rad(a.lat), rad(a.lng), rad(b.lat), rad(b.lng)];
	const h =
		Math.sin((lat2 - lat1) / 2) ** 2 +
		Math.cos(lat1) * Math.cos(lat2) * Math.sin((lng2 - lng1) / 2) ** 2;
	return 6371 * 2 * Math.asin(Math.sqrt(h));
}

export function money(v: number, currency: string): string {
	return `${fmtG(v)} ${CURRENCY_UNIT[currency] ?? currency}`;
}

export class Place {
	constructor(
		readonly name: string,
		readonly lat: number,
		readonly lng: number,
		readonly kind = "place", // place / hub / hotel / poi / restaurant
		readonly ref: string | null = null,
		/** 路程矩阵中的地点键（仅内部使用，不写入输出）；默认同 ref */
		private readonly routeKey: string | null = null,
	) {}

	get key(): string | null {
		return this.routeKey ?? this.ref;
	}

	toDict() {
		return { name: this.name, lat: this.lat, lng: this.lng, kind: this.kind, ref: this.ref };
	}
}

// ---------------------------------------------------------------- 行程条目

export type NeedFlag = { need: NeedKey; label: string; ok: boolean; detail?: string };

export type TravelItem = {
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
	path: Array<[number, number]>;
	phase?: string;
};

export type StopItem = {
	type: "stop";
	poi_id: string;
	name: string;
	area: string;
	lat: number;
	lng: number;
	tags: Array<string>;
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
	access: {
		wheelchair: boolean;
		accessible_toilet: boolean;
		aed: boolean;
		parking: boolean;
		elevator: boolean;
		rest_seats: boolean;
		note: string;
	};
	need_flags: Array<NeedFlag>;
	/** OSM 周边 500 m 内最近的 AED / 无障碍厕所（仅 Cloudflare 版，有记录时才出现） */
	nearby?: Nearby;
	why: Array<string>;
	warnings: Array<string>;
	sources: { hours: string; ticket: string; queue: string; walking: string; access: string };
};

export type MealItem = {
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
	need_flags: Array<NeedFlag>;
	/** OSM 周边 500 m 内最近的 AED / 无障碍厕所（仅 Cloudflare 版，有记录时才出现） */
	nearby?: Nearby;
	warnings: Array<string>;
	source?: string;
};

export type RestItem = {
	type: "rest";
	start: string;
	end: string;
	minutes: number;
	where: string;
	reason: string;
	phase?: string;
};
export type WaitItem = {
	type: "wait";
	start: string;
	end: string;
	minutes: number;
	reason: string;
	phase?: string;
};

export type IntercityItem = {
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
	path: Array<[number, number]>;
	hub_kind: string;
};

export type DepartItem = {
	type: "depart";
	time: string;
	kind: string;
	hub: string;
	lat: number;
	lng: number;
	note: string;
	phase?: string;
};

export type Item =
	| TravelItem
	| StopItem
	| MealItem
	| RestItem
	| WaitItem
	| IntercityItem
	| DepartItem;

export type DayPlan = {
	index: number;
	date: string;
	weekday: string;
	weather: WeatherRow | null;
	start: ReturnType<Place["toDict"]> & { time: string };
	end: ReturnType<Place["toDict"]> & { time: string };
	items: Array<Item>;
	stats: { stops: number; walk_m: number; travel_min: number; queue_min: number };
};

type HotelPick = HotelRow & { missing: Array<string> };
type Hub = { id?: string; name: string; lat: number; lng: number; kind: string };

export type CostLine = {
	category: string;
	label: string;
	amount: number;
	currency: string;
	formula: string;
};

export type Plan = {
	city: { id: string; name: string; country: string; currency: string; lat: number; lng: number };
	days: Array<DayPlan>;
	hotel: {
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
		access: { accessible_room: boolean; parking: boolean; aed: boolean; elevator: boolean };
		missing: Array<string>;
		source: string;
	} | null;
	intercity: { go: IntercityItem | null; back: IntercityItem | null; day_trip: boolean } | null;
	cost: {
		lines: Array<CostLine>;
		totals: Record<string, number>;
		by_category: Record<string, Record<string, number>>;
		per_person: Record<string, number>;
	};
	needs_coverage: Array<{
		need: NeedKey;
		label: string;
		covered: number;
		total: number;
		missing: Array<string>;
	}>;
	excluded: Array<{ id: string; name: string; reasons: Array<string> }>;
	warnings: Array<string>;
	notes: Array<string>;
	sources_used: Array<string>;
	request?: ReturnType<typeof requestToDict>;
	title?: string;
};

type Choice = {
	poi: Poi;
	leg: TravelItem;
	wait: number;
	queue: number;
	qlabel: string;
	s: number;
	e: number;
	why: Array<string>;
	shortened: boolean;
};

type ScoringWeather = { condition: string; wind_level: number } | null;

/** 可计算需求满足情况的地点（景点、餐厅、酒店行的共同字段）。 */
type FlagSource = {
	intensity?: number;
	walk_m?: number;
	wheelchair?: boolean | number;
	aed?: boolean | number;
	accessible_toilet?: boolean | number;
	parking?: boolean | number;
};

function dateOf(iso: string): number {
	return parseIsoDate(iso) ?? 0;
}

export class Planner {
	readonly city: City;
	readonly currency: string;
	readonly sources = new Set<string>([CONSTANTS_SOURCE]);
	warnings: Array<string> = [];
	readonly notes: Array<string>;
	private readonly walkProfile: "normal" | "mobility" | "wheelchair";
	private readonly slow: boolean;
	private readonly needsRest: boolean;
	private readonly prefs = new Map<string, number>(); // 可落实的「指定到达时间」，在 plan() 中校验后填入

	constructor(
		private readonly repo: Repo,
		private readonly req: TripRequest,
	) {
		const city = repo.city(req.city ?? "");
		if (!city) {
			throw new Error(`未知城市：${req.city ?? ""}`);
		}
		this.city = city;
		this.currency = city.currency;
		this.notes = [...req.notes];
		const n = req.needs;
		this.walkProfile = n.wheelchair ? "wheelchair" : n.mobility ? "mobility" : "normal";
		this.slow = this.walkProfile !== "normal";
		this.needsRest = this.slow || req.party.seniors > 0;
	}

	// ================================================================ 交通
	/** 两地之间的真实路程（高德距离矩阵，仅国内城市）；没有数据时返回 undefined，回退到估算。 */
	private realLeg(mode: RouteMode, a: Place, b: Place): RouteLeg | undefined {
		if (!a.key || !b.key || a.key === b.key) {
			return undefined;
		}
		return this.repo.routeLeg(this.city.id, mode, a.key, b.key);
	}

	leg(a: Place, b: Place, depart: number): TravelItem {
		const estimateKm = haversineKm(a, b) * DETOUR;
		const walkReal = this.realLeg("walk", a, b);
		const driveReal = this.realLeg("drive", a, b);
		const walkKm = walkReal ? walkReal.distance_m / 1000 : estimateKm;
		const driveKm = driveReal ? driveReal.distance_m / 1000 : estimateKm;
		const n = groupSize(this.req);
		const walkKmh = this.slow ? SLOW_WALK_KMH : WALK_KMH;
		let mode: TravelItem["mode"] = "walk";
		// 按步行路程判断是否改乘交通工具
		if (pyRound(walkKm * 1000) > WALK_MAX_M[this.walkProfile]) {
			mode =
				this.req.transport === "drive" ? "drive" : this.req.transport === "taxi" ? "taxi" : "metro";
			if (mode === "metro" && this.slow) {
				mode = "taxi"; // 行动不便：地铁换乘步行多，改打车
			}
		}
		const real = mode === "walk" ? walkReal : driveReal;
		const km = mode === "walk" ? walkKm : driveKm;
		const distM = pyRound(km * 1000);
		const realMin = real ? real.duration_s / 60 : 0;
		// 公式里注明路程来自高德，便于核对
		const via = real ? `高德${mode === "walk" ? "步行" : "驾车"}路程 ` : "";
		if (real) {
			this.sources.add(ROUTE_SOURCE);
		}
		let cost = 0;
		let formula: string;
		let walkM = 0;
		let minutes: number;
		if (mode === "walk") {
			// 高德按常规步速计时；行动不便者按步速比例放宽
			minutes = Math.max(1, pyRound(real ? realMin * (WALK_KMH / walkKmh) : (km / walkKmh) * 60));
			walkM = distM;
			formula = real
				? `${via}${fixed1(km)} km，约 ${pyRound(realMin)} 分钟` +
					(this.slow ? `（按慢行步速放宽为 ${minutes} 分钟）` : "")
				: `${fixed1(km)} km ÷ ${fmtG(walkKmh)} km/h`;
		} else if (mode === "taxi") {
			minutes = pyRound(real ? realMin + TAXI_WAIT_MIN : (km / TAXI_KMH) * 60 + TAXI_WAIT_MIN);
			const c = this.city;
			let fare = c.taxi_base_fare + Math.max(0, km - c.taxi_base_km) * c.taxi_per_km;
			fare = this.currency === "JPY" ? pyRoundTens(fare) : pyRound1(fare);
			const cars = Math.ceil(n / TAXI_SEATS);
			cost = fare * cars;
			formula =
				`${via ? `${via}${fixed1(km)} km：` : ""}起步 ${fmtG(c.taxi_base_fare)}（${fmtG(c.taxi_base_km)} km）+ ${fixed1(Math.max(0, km - c.taxi_base_km))} km` +
				` × ${fmtG(c.taxi_per_km)} ≈ ${money(fare, this.currency)} × ${cars} 辆`;
			this.sources.add(c.taxi_source);
		} else if (mode === "metro") {
			minutes = pyRound((km / METRO_KMH) * 60 + METRO_ACCESS_MIN);
			const fare = this.metroFare(km);
			cost = fare * n;
			walkM = METRO_ACCESS_WALK_M;
			formula = `${via}${fixed1(km)} km 计程票价 ${money(fare, this.currency)} × ${n} 人`;
			this.sources.add(this.city.metro_source);
		} else {
			minutes = pyRound(real ? realMin + PARK_MIN : (km / DRIVE_KMH) * 60 + PARK_MIN);
			formula = real
				? `${via}${fixed1(km)} km，约 ${pyRound(realMin)} 分钟 + 停车 ${PARK_MIN} 分钟；停车费以现场为准`
				: `${fixed1(km)} km ÷ ${DRIVE_KMH} km/h + 停车 ${PARK_MIN} 分钟；停车费以现场为准`;
		}
		return {
			type: "travel",
			mode,
			from: a.name,
			to: b.name,
			depart: fmt(depart),
			arrive: fmt(depart + minutes),
			minutes,
			distance_m: distM,
			walk_m: walkM,
			cost,
			currency: this.currency,
			formula,
			path: [
				[a.lat, a.lng],
				[b.lat, b.lng],
			],
		};
	}

	private metroFare(km: number): number {
		const tiers = this.city.metro_tiers;
		for (const [limit, fare] of tiers) {
			if (km <= limit) {
				return fare;
			}
		}
		const [lastLimit = 0, lastFare = 0] = tiers.at(-1) ?? [];
		const extra = Math.ceil((km - lastLimit) / 20) * this.city.metro_extra;
		return lastFare + extra;
	}

	// ================================================================ 景点筛选
	/** 返回每个已勾选需求在该地点是否满足（用于路线标注）。 */
	needFlags(item: FlagSource): Array<NeedFlag> {
		const flags: Array<NeedFlag> = [];
		const n = this.req.needs;
		if (n.mobility && item.intensity !== undefined) {
			flags.push({
				need: "mobility",
				label: "步行强度",
				ok: item.intensity <= 2,
				detail: `强度 ${item.intensity}/3，园内步行约 ${item.walk_m ?? 0} m`,
			});
		}
		for (const key of ["wheelchair", "aed", "accessible_toilet", "parking"] as const) {
			if (n[key] && item[key] !== undefined) {
				flags.push({ need: key, label: NEED_LABELS[key], ok: Boolean(item[key]) });
			}
		}
		return flags;
	}

	/**
	 * OSM 周边设施：为 AED / 无障碍厕所需求补充「附近约 N m 有」的说明。
	 * 只补充证据，不改变 ok（OSM 记录的是周边设施，不等于场馆自身有）。
	 */
	private withNearby(
		at: { lat: number; lng: number },
		flags: Array<NeedFlag>,
	): { nearby?: Nearby; flags: Array<NeedFlag> } {
		const nearby = this.repo.nearby(this.city.id, at);
		if (!nearby) {
			return { flags };
		}
		this.sources.add(OSM_SOURCE);
		return {
			nearby,
			flags: flags.map((f) => {
				const hit = f.need === "aed" || f.need === "accessible_toilet" ? nearby[f.need] : undefined;
				if (!hit) {
					return f;
				}
				const where = hit.name ? `（${hit.name}）` : "";
				return { ...f, detail: `OSM：约 ${hit.distance_m} m 处有${f.label}${where}` };
			}),
		};
	}

	hardReasons(poi: Poi, date: number, strictSoft: boolean): Array<string> {
		const reasons: Array<string> = [];
		const wd = weekday(date);
		if (poi.closed_weekdays.includes(wd)) {
			reasons.push(`周${WEEKDAY_CN[wd] ?? ""}闭馆/休市`);
		}
		const n = this.req.needs;
		if (n.wheelchair && !poi.wheelchair) {
			reasons.push("轮椅无法通行");
		} else if (n.mobility && !n.wheelchair && poi.intensity >= 3) {
			reasons.push("步行强度高（台阶多或路线长），不符合平缓路线要求");
		}
		if (n.parking && !poi.parking) {
			reasons.push("无停车场");
		}
		if (strictSoft) {
			for (const key of SOFT_NEEDS) {
				if (n[key] && !poi[key]) {
					reasons.push(`无${NEED_LABELS[key]}记录`);
				}
			}
		}
		return reasons;
	}

	score(poi: Poi, weather: ScoringWeather): [number, Array<string>] {
		const why: Array<string> = [];
		let s = poi.rating * 2;
		const tags = new Set(poi.tags);
		const hit = this.req.interests.filter((t) => tags.has(t));
		if (hit.length) {
			s += 3 * hit.length;
			why.push(`匹配兴趣：${hit.join("、")}`);
		}
		if (this.req.must_visit.includes(poi.id)) {
			s += 100;
			why.push("用户指定");
		}
		if (weather) {
			const rainy = weather.condition.includes("雨");
			if (rainy && !poi.indoor) {
				s -= 4;
			} else if (rainy && poi.indoor) {
				s += 2;
				why.push("雨天室内");
			}
			if (weather.wind_level >= 5 && tags.has("观景") && !poi.indoor) {
				s -= 3;
			}
		}
		if (this.needsRest) {
			s -= (poi.intensity - 1) * 1.5;
		}
		if (this.slow) {
			s -= (poi.walk_m / 1000) * 2; // 行动不便：园内步行越长越不优先
			if (poi.intensity === 1) {
				why.push("步行强度低");
			}
		}
		if (this.req.party.children && tags.has("亲子")) {
			s += 2;
		}
		return [s, why];
	}

	queueMinutes(poi: Poi, date: number, t: number): [number, string] {
		const dayType = weekday(date) >= 5 ? "weekend" : "weekday";
		const period = t < 660 ? "morning" : t < 840 ? "midday" : "afternoon";
		const label =
			{ weekday: "工作日", weekend: "周末" }[dayType] +
			{ morning: "上午", midday: "午间", afternoon: "下午" }[period];
		return [poi.queue[dayType]?.[period] ?? 0, label];
	}

	// ================================================================ 单日规划
	planDay(
		date: number,
		start: Place,
		startT: number,
		end: Place,
		deadline: number,
		visited: Set<string>,
		pool: Array<Poi>,
		weather: ScoringWeather,
	): { items: Array<Item>; end_time: string } {
		const items: Array<Item> = [];
		let t = startT;
		let here = start;
		let stops = 0;
		let walked = 0;
		let lunched = startT >= toMin(LUNCH_LATEST);
		let dined = deadline < toMin("19:00");
		const maxStops = MAX_STOPS[this.req.pace];
		const factor = PACE_FACTOR[this.req.pace] * (this.slow ? MOBILITY_FACTOR : 1);

		const lunchAt = this.req.lunch_at ? toMin(this.req.lunch_at) : null;
		const lunchFrom = lunchAt ? lunchAt - 25 : toMin(LUNCH_FROM);

		const eatLunch = (t0: number, here0: Place): [number, Place] => {
			const [afterMeal, here1] = this.meal(items, "午餐", t0, here0, lunchAt);
			let t1 = afterMeal;
			if (this.req.infant_nap && deadline - t1 > NAP_MIN + 30) {
				items.push({
					type: "rest",
					start: fmt(t1),
					end: fmt(t1 + NAP_MIN),
					minutes: NAP_MIN,
					where: here1.name,
					reason: "婴儿午睡：在餐厅或就近室内安静处休息，下一站优先室内景点",
				});
				t1 += NAP_MIN;
			}
			return [t1, here1];
		};

		for (;;) {
			if (!lunched && lunchFrom <= t && t <= toMin(LUNCH_LATEST)) {
				[t, here] = eatLunch(t, here);
				lunched = true;
				continue;
			}
			if (!dined && t >= toMin(DINNER_FROM)) {
				if (deadline - t >= MEAL_MIN + 30) {
					[t, here] = this.meal(items, "晚餐", t, here, null);
				}
				dined = true;
				continue;
			}
			if (stops >= maxStops) {
				break;
			}
			let choice = this.pick(
				date,
				t,
				here,
				end,
				deadline,
				visited,
				pool,
				weather,
				factor,
				lunched,
				true,
				walked,
				lunchAt,
			);
			if (choice === null && !lunched && toMin("10:30") <= t && t <= toMin(LUNCH_LATEST)) {
				[t, here] = eatLunch(t, here); // 下一站放不进午餐前，先吃饭
				lunched = true;
				continue;
			}
			if (choice === null && !lunched) {
				choice = this.pick(
					date,
					t,
					here,
					end,
					deadline,
					visited,
					pool,
					weather,
					factor,
					lunched,
					false,
					walked,
					lunchAt,
				);
			}
			if (choice === null) {
				break;
			}
			const { poi, leg, wait, queue, qlabel, s, e, why, shortened } = choice;
			if (
				!lunched &&
				t >= toMin("10:30") &&
				s < toMin("13:00") &&
				e > toMin("13:45") &&
				!lunchAt &&
				fitsAfterLunch(poi, leg, t, factor)
			) {
				[t, here] = eatLunch(t, here); // 长时间游览会跨过午餐：先吃饭再去
				lunched = true;
				continue;
			}
			items.push(leg);
			if (wait >= 5) {
				items.push({
					type: "wait",
					start: leg.arrive,
					end: fmt(toMin(leg.arrive) + wait),
					minutes: wait,
					reason: `等待 ${poi.name} ${poi.open_time} 开门`,
				});
			}
			items.push(this.stopItem(poi, date, s, e, queue, qlabel, why, shortened));
			visited.add(poi.id);
			stops += 1;
			walked += poi.walk_m + leg.walk_m;
			t = e;
			here = new Place(poi.name, poi.lat, poi.lng, "poi", poi.id);
			if (this.needsRest && poi.intensity >= 2 && deadline - t > REST_MIN + 30) {
				items.push({
					type: "rest",
					start: fmt(t),
					end: fmt(t + REST_MIN),
					minutes: REST_MIN,
					where: poi.name,
					reason: poi.rest_seats ? "园内休息座椅歇脚" : "就近找座位歇脚（该点无座椅记录）",
				});
				t += REST_MIN;
			}
		}

		if (!lunched && startT < toMin("12:30") && t > toMin("12:30")) {
			this.warnings.push(`${isoDate(date)} 行程未能安排午餐时段，建议自带简餐`);
		}
		const back = this.leg(here, end, t);
		items.push(back);
		if (toMin(back.arrive) > deadline + 1) {
			this.warnings.push(
				`${isoDate(date)} 返回 ${end.name} 预计 ${back.arrive}，晚于计划时间 ${fmt(deadline)}`,
			);
		}
		return { items, end_time: back.arrive };
	}

	private pick(
		date: number,
		t: number,
		here: Place,
		end: Place,
		deadline: number,
		visited: Set<string>,
		pool: Array<Poi>,
		weather: ScoringWeather,
		factor: number,
		lunched: boolean,
		protectLunch: boolean,
		walked: number,
		lunchAt: number | null,
	): Choice | null {
		let best: Choice | null = null;
		let bestVal = -1e9;
		for (const poi of pool) {
			if (visited.has(poi.id)) {
				continue;
			}
			const leg = this.leg(here, new Place(poi.name, poi.lat, poi.lng, "place", null, poi.id), t);
			const arrive = toMin(leg.arrive);
			if (arrive > toMin(poi.last_entry)) {
				continue;
			}
			let entry = Math.max(arrive, toMin(poi.open_time));
			const pref = this.prefs.get(poi.id);
			if (pref !== undefined) {
				if (arrive < pref - 20) {
					continue; // 用户指定了到达时间：先安排其他景点
				}
				entry = Math.max(entry, pref);
			}
			const wait = entry - arrive;
			if (wait > 90) {
				continue;
			}
			const [queue, qlabel] = this.queueMinutes(poi, date, entry);
			const s = entry + queue;
			const dur = pyRound(poi.visit_min * factor);
			let e = s + dur;
			let shortened = false;
			if (e > toMin(poi.close_time)) {
				if (toMin(poi.close_time) - s < dur * 0.6) {
					continue;
				}
				e = toMin(poi.close_time);
				shortened = true;
			}
			const home = this.leg(new Place(poi.name, poi.lat, poi.lng, "place", null, poi.id), end, e);
			if (e + home.minutes > deadline) {
				continue;
			}
			if (
				protectLunch &&
				!lunched &&
				!this.req.must_visit.includes(poi.id) &&
				s < toMin("13:00") &&
				e > toMin("13:45")
			) {
				continue;
			}
			if (lunchAt !== null && !lunched && s < lunchAt + MEAL_MIN && e + 15 > lunchAt) {
				continue; // 固定午饭时间：不能和游览冲突
			}
			if (
				this.slow &&
				walked + poi.walk_m > WALK_BUDGET_M.mobility &&
				!this.req.must_visit.includes(poi.id)
			) {
				continue; // 行动不便：累计步行超出预算的景点不再加入
			}
			const [sc, why] = this.score(poi, weather);
			const val = sc - 0.05 * leg.minutes - 0.03 * wait - 0.02 * queue;
			if (val > bestVal) {
				bestVal = val;
				best = { poi, leg, wait, queue, qlabel, s, e, why, shortened };
			}
		}
		return best;
	}

	private stopItem(
		poi: Poi,
		date: number,
		s: number,
		e: number,
		queue: number,
		qlabel: string,
		why: Array<string>,
		shortened: boolean,
	): StopItem {
		const p = this.req.party;
		const ticket =
			poi.ticket_adult * p.adults + poi.ticket_senior * p.seniors + poi.ticket_child * p.children;
		const parts = (
			[
				[poi.ticket_adult, p.adults],
				[poi.ticket_senior, p.seniors],
				[poi.ticket_child, p.children],
			] as const
		)
			.filter(([, count]) => count)
			.map(([price, count]) => `${fmtG(price)}×${count}`);
		for (const src of [
			poi.hours_source,
			poi.ticket_source,
			poi.walking_source,
			poi.access_source,
			poi.queue_source,
		]) {
			this.sources.add(src);
		}
		const warnings: Array<string> = [];
		if (this.req.must_visit.includes(poi.id)) {
			const reasons = this.hardReasons(poi, date, true);
			if (reasons.length) {
				warnings.push(`用户指定保留，但${reasons.join("、")}`);
			}
		}
		const { nearby, flags } = this.withNearby(poi, this.needFlags(poi));
		warnings.push(
			...flags
				.filter((f) => !f.ok && f.need !== "mobility")
				.map((f) => `⚠ 此站无${f.label}记录${f.detail ? `，${f.detail}` : ""}`),
		);
		if (flags.some((f) => f.need === "mobility" && !f.ok)) {
			warnings.push("⚠ 步行强度高，建议借用轮椅或缩短游览");
		}
		if (shortened) {
			warnings.push(`闭馆时间 ${poi.close_time}，游览时间被压缩`);
		}
		return {
			type: "stop",
			poi_id: poi.id,
			name: poi.name,
			area: poi.area,
			lat: poi.lat,
			lng: poi.lng,
			tags: poi.tags,
			indoor: poi.indoor,
			queue_start: fmt(s - queue),
			queue_min: queue,
			queue_label: qlabel,
			start: fmt(s),
			end: fmt(e),
			visit_min: e - s,
			hours: {
				open: poi.open_time,
				close: poi.close_time,
				last_entry: poi.last_entry,
				note: poi.hours_note,
			},
			ticket: {
				total: ticket,
				currency: this.currency,
				formula: ticket ? `${parts.join(" + ")} = ${money(ticket, this.currency)}` : "免费",
				note: poi.ticket_note,
			},
			walking: {
				intensity: poi.intensity,
				walk_m: poi.walk_m,
				stairs: poi.stairs,
				note: poi.walking_note,
			},
			access: {
				wheelchair: poi.wheelchair,
				accessible_toilet: poi.accessible_toilet,
				aed: poi.aed,
				parking: poi.parking,
				elevator: poi.elevator,
				rest_seats: poi.rest_seats,
				note: poi.access_note,
			},
			need_flags: flags,
			...(nearby ? { nearby } : null),
			why,
			warnings,
			sources: {
				hours: poi.hours_source,
				ticket: poi.ticket_source,
				queue: poi.queue_source,
				walking: poi.walking_source,
				access: poi.access_source,
			},
		};
	}

	private meal(
		items: Array<Item>,
		label: string,
		t: number,
		here: Place,
		notBefore: number | null,
	): [number, Place] {
		const n = this.req.needs;
		const local = this.city.local_cuisines;
		const wantLocal = this.req.local_food && label === "午餐";
		let best: RestaurantRow | null = null;
		let bestVal = 1e9;
		for (const r of this.repo.restaurants(this.city.id)) {
			const km = haversineKm(here, r);
			const arrive =
				t + this.leg(here, new Place(r.name, r.lat, r.lng, "place", null, r.id), t).minutes;
			if (!(toMin(r.open_time) <= arrive && arrive + MEAL_MIN <= toMin(r.close_time))) {
				continue;
			}
			let penalty =
				(["wheelchair", "accessible_toilet", "aed", "parking"] as const).filter(
					(k) => n[k] && !r[k],
				).length * 3;
			if (wantLocal && !local.some((c) => r.cuisine.includes(c))) {
				penalty += 4; // 想吃当地特色：非本地菜系明显降权
			}
			const val = km + penalty;
			if (val < bestVal) {
				best = r;
				bestVal = val;
			}
		}
		if (best === null || bestVal > 6) {
			items.push({
				type: "meal",
				label,
				start: fmt(t),
				end: fmt(t + MEAL_MIN),
				name: "就近用餐",
				restaurant_id: null,
				cost: 0,
				currency: this.currency,
				formula: "数据库中附近无合适餐厅，未计入费用",
				need_flags: [],
				warnings: [],
			});
			return [t + MEAL_MIN, here];
		}
		const chosen = best;
		const place = new Place(chosen.name, chosen.lat, chosen.lng, "restaurant", chosen.id);
		const leg = this.leg(here, place, t);
		if (leg.minutes > 1) {
			items.push(leg);
		}
		const s = Math.max(toMin(leg.arrive), notBefore || 0);
		if (s > toMin(leg.arrive) + 4) {
			items.push({
				type: "wait",
				start: leg.arrive,
				end: fmt(s),
				minutes: s - toMin(leg.arrive),
				reason: `按要求 ${fmt(s)} 开始午餐，先在附近稍作休息`,
			});
		}
		const g = groupSize(this.req);
		const { nearby, flags } = this.withNearby(chosen, this.needFlags(chosen));
		this.sources.add(chosen.source);
		const isLocal = local.some((c) => chosen.cuisine.includes(c));
		if (wantLocal && !isLocal) {
			this.warnings.push(
				`附近没有数据库收录的当地特色餐厅，午餐安排在「${chosen.name}」（${chosen.cuisine}）`,
			);
		}
		items.push({
			type: "meal",
			label,
			start: fmt(s),
			end: fmt(s + MEAL_MIN),
			name: chosen.name,
			restaurant_id: chosen.id,
			cuisine: chosen.cuisine,
			local: isLocal,
			lat: chosen.lat,
			lng: chosen.lng,
			cost: chosen.avg_price * g,
			currency: this.currency,
			// 高德等实时接口取到的人均是真实参考价，只有样例数据才标「样例」
			formula: `人均 ${money(chosen.avg_price, this.currency)}${
				this.repo.sources([chosen.source])[0]?.kind === "api" ? "（高德参考）" : "（样例）"
			}× ${g} 人`,
			need_flags: flags,
			...(nearby ? { nearby } : null),
			warnings: flags
				.filter((f) => !f.ok)
				.map((f) => `⚠ 餐厅无${f.label}记录${f.detail ? `，${f.detail}` : ""}`),
			source: chosen.source,
		});
		return [s + MEAL_MIN, place];
	}

	// ================================================================ 住宿与城际
	pickHotel(pois: Array<Poi>): HotelPick | null {
		const hotels = this.repo.hotels(this.city.id);
		const n = this.req.needs;
		const cx = pois.length ? pois.reduce((sum, p) => sum + p.lat, 0) / pois.length : this.city.lat;
		const cy = pois.length ? pois.reduce((sum, p) => sum + p.lng, 0) / pois.length : this.city.lng;
		const ranked: Array<[number, number, HotelRow, Array<string>]> = [];
		for (const h of hotels) {
			const missing: Array<string> = [];
			if (n.wheelchair && !h.accessible_room) {
				missing.push("无障碍客房");
			}
			if (n.parking && !h.parking) {
				missing.push("停车场");
			}
			if (n.aed && !h.aed) {
				missing.push("AED");
			}
			if (n.mobility && !h.elevator) {
				missing.push("电梯");
			}
			const km = haversineKm({ lat: cx, lng: cy }, h);
			ranked.push([missing.length, -h.rating + km * 0.15, h, missing]);
		}
		const first = ranked.toSorted((a, b) => a[0] - b[0] || a[1] - b[1])[0];
		if (!first) {
			return null;
		}
		const [, , h, missing] = first;
		this.sources.add(h.source);
		return { ...h, missing };
	}

	/** 返回 [线路, 是否可当天往返]。 */
	pickRoute(): [Route | null, boolean] {
		if (!this.req.origin) {
			return [null, false];
		}
		let routes = this.repo.routes(this.req.origin, this.city.id);
		// 仅 Cloudflare 版：数据库没有收录班次时按距离估算（复现评测时不估算，与 Python 版一致）
		const estimated = routes.length
			? undefined
			: this.repo.estimatedRoute(this.req.origin, this.city.id);
		if (estimated) {
			routes = [estimated];
			this.notes.push(
				`数据库未收录 ${this.req.origin_name ?? ""}→${this.city.name} 的班次，已按约 ${estimated.distance_km ?? 0} km 的距离估算` +
					// 方式名自带「（估算）」标注，句中已说明是估算，这里去掉避免重复
					`${estimated.mode.replace("（估算）", "")}约 ${estimated.duration_min} 分钟、每小时一班；实际车次与票价请以 12306 / 航司为准`,
			);
		}
		if (!routes.length) {
			this.warnings.push(
				`数据库中没有 ${this.req.origin_name ?? ""}→${this.city.name} 的城际班次，按已在当地规划`,
			);
			return [null, false];
		}
		const dayTrip = routes.filter(
			(r) => r.duration_min <= DAY_TRIP_MAX_MIN && r.tz_shift_min === 0,
		);
		if (dayTrip[0]) {
			return [dayTrip[0], true];
		}
		let shortest = routes[0] ?? null;
		for (const r of routes) {
			if (shortest && r.duration_min < shortest.duration_min) {
				shortest = r;
			}
		}
		return [shortest, false];
	}

	intercityLeg(route: Route, date: number, depart: string, back: boolean): IntercityItem {
		const p = this.req.party;
		const price = route.price;
		const total = price.adult * p.adults + price.senior * p.seniors + price.child * p.children;
		const [frm, to] = back ? [route.to_hub, route.from_hub] : [route.from_hub, route.to_hub];
		const shift = (back ? -route.tz_shift_min : route.tz_shift_min) || 0; // 避免 -0
		const arrive = toMin(depart) + route.duration_min + shift;
		this.sources.add(route.source);
		const code = `${route.code_prefix}-${depart.replace(":", "")}`;
		const parts = (
			[
				[price.adult, p.adults],
				[price.senior, p.seniors],
				[price.child, p.children],
			] as const
		)
			.filter(([, count]) => count)
			.map(([v, count]) => `${fmtG(v)}×${count}`);
		return {
			type: "intercity",
			direction: back ? "back" : "go",
			mode: route.mode,
			code,
			date: isoDate(date),
			from: frm.name,
			to: to.name,
			depart,
			arrive: fmt(arrive),
			duration_min: route.duration_min,
			tz_shift_min: shift,
			cost: total,
			currency: route.currency,
			// 估算班次不编造票价
			formula: route.estimated
				? `估算班次：直线约 ${route.distance_km ?? 0} km，按估算规则约 ${route.duration_min} 分钟；票价未收录，请以 12306 / 航司为准`
				: `${parts.join(" + ")} = ${money(total, route.currency)}`,
			source: route.source,
			path: [
				[frm.lat, frm.lng],
				[to.lat, to.lng],
			],
			hub_kind: to.kind,
		};
	}

	// ================================================================ 总流程
	plan(): Plan {
		const req = this.req;
		const first = dateOf(req.date ?? "");
		const [lo, hi] = this.repo.weatherRange();
		const [route, dayTrip] = this.pickRoute();
		const days = req.days;
		if (route && !dayTrip && days === 1) {
			this.notes.push(
				`${req.origin_name ?? ""}→${this.city.name} 单程约 ${route.duration_min} 分钟，` +
					"不宜当天往返：已安排当天入住，返程请另选日期",
			);
		}

		const allPois = this.repo.pois(this.city.id);
		const poolByDate = new Map<number, Array<Poi>>();
		const excluded = new Map<string, { name: string; reasons: Array<string> }>();
		for (let i = 0; i < days; i++) {
			const d = addDays(first, i);
			const [pool, relaxed] = this.pool(allPois, d);
			poolByDate.set(d, pool);
			if (relaxed) {
				this.warnings.push(
					`${isoDate(d)} 满足全部 AED/无障碍厕所要求的景点不足，已放宽并在路线中标出未满足的站点`,
				);
			}
			for (const p of allPois) {
				if (!pool.includes(p) && !excluded.has(p.id)) {
					excluded.set(p.id, { name: p.name, reasons: this.hardReasons(p, d, !relaxed) });
				}
			}
		}

		this.checkClaimsAndPrefs(first, allPois);
		const needHotel = days > 1 || (route !== null && !dayTrip) || req.want_hotel;
		const hotel = needHotel ? this.pickHotel(poolByDate.get(first) ?? []) : null;
		if (hotel && hotel.missing.length) {
			this.warnings.push(`推荐酒店缺少：${hotel.missing.join("、")}（数据库内没有完全满足的酒店）`);
		}
		const center = new Place(
			`${this.city.name}市中心出发点`,
			this.city.lat,
			this.city.lng,
			"place",
			null,
			centerKey(this.city.id),
		);
		const home = hotel ? new Place(hotel.name, hotel.lat, hotel.lng, "hotel", hotel.id) : center;

		let go: IntercityItem | null = null;
		let back: IntercityItem | null = null;
		const visited = new Set<string>();
		const dayPlans: Array<DayPlan> = [];
		for (let i = 0; i < days; i++) {
			const d = addDays(first, i);
			const weather = this.repo.weather(this.city.id, isoDate(d)) ?? null;
			if (weather) {
				this.sources.add(weather.source);
			} else {
				this.warnings.push(`${isoDate(d)} 不在天气数据范围（${lo}~${hi}），未考虑天气`);
			}
			let planWeather: ScoringWeather = weather;
			if (req.rain_expected && (weather === null || !weather.condition.includes("雨"))) {
				// 数据库天气保持原样，只在排序时按雨天偏好室内
				planWeather = { ...(weather ?? { wind_level: 0 }), condition: "雨（用户预计）" };
				const dbTxt = weather
					? `数据库样例天气为${weather.condition}，降水概率 ${weather.precip_prob}%`
					: "数据库没有当天天气";
				this.notes.push(`${isoDate(d)} ${dbTxt}；你提到可能下雨，已按雨天优先安排室内景点`);
			}
			let start = home;
			let startT = toMin(req.start_time);
			let end = home;
			let deadline = toMin(req.end_time);
			const pre: Array<Item> = [];
			let post: Array<Item> = [];
			if (route && i === 0) {
				const dep = this.firstDeparture(route.go_departures);
				go = this.intercityLeg(route, d, dep, false);
				pre.push(go);
				const hub = route.to_hub;
				start = new Place(hub.name, hub.lat, hub.lng, "hub", null, hub.id);
				startT = toMin(go.arrive) + (HUB_EXIT_MIN[hub.kind] ?? 0);
			}
			const leave = i === days - 1 && req.depart_at !== null;
			let leaveHub: Hub | null = null;
			let hubPlace: Place | null = null;
			if (leave) {
				leaveHub = this.cityHub(req.depart_kind);
				hubPlace = new Place(
					leaveHub.name,
					leaveHub.lat,
					leaveHub.lng,
					"hub",
					null,
					leaveHub.id ?? null,
				);
				if (req.hotel_by && hotel) {
					end = home;
					deadline = toMin(req.hotel_by);
				} else {
					end = hubPlace;
					deadline = toMin(req.depart_at ?? "00:00") - (HUB_CHECKIN_MIN[leaveHub.kind] ?? 0);
				}
			} else if (route && i === days - 1 && (dayTrip || days > 1)) {
				const hub = route.to_hub;
				const latest = deadline + (dayTrip ? 90 : 30);
				const dep = lastDeparture(route.back_departures, latest);
				if (dep) {
					back = this.intercityLeg(route, d, dep, true);
					end = new Place(hub.name, hub.lat, hub.lng, "hub", null, hub.id);
					deadline = toMin(dep) - (HUB_CHECKIN_MIN[hub.kind] ?? 0);
					post.push(back);
				} else {
					this.warnings.push("没有合适的返程班次，请调整结束时间");
				}
			}
			if (route && i === 0 && !dayTrip && hotel) {
				end = home; // 抵达日晚上回酒店
			}
			const free = deadline - startT;
			if (free < 120) {
				const why =
					free > 0
						? `${fmt(startT)} 才能开始游览，${fmt(deadline)} 就要结束`
						: `开始时间 ${fmt(startT)} 已晚于必须结束的时间 ${fmt(deadline)}`;
				this.warnings.unshift(
					`${isoDate(d)} 可游览时间严重不足：${why}（约 ${Math.max(free, 0)} 分钟）。请检查出发地、离开时间或天数是否互相冲突`,
				);
			}
			const day = this.planDay(
				d,
				start,
				startT,
				end,
				deadline,
				visited,
				poolByDate.get(d) ?? [],
				planWeather,
			);
			if (leave && leaveHub && hubPlace) {
				post = this.leaveItems(
					day.end_time,
					end,
					leaveHub,
					hubPlace,
					Boolean(req.hotel_by && hotel),
				);
			}
			const items = [...pre, ...day.items, ...post];
			const stops = items.filter((x): x is StopItem => x.type === "stop");
			const walkM =
				stops.reduce((sum, x) => sum + x.walking.walk_m, 0) +
				items.reduce((sum, x) => sum + (x.type === "travel" ? x.walk_m : 0), 0);
			const budget = WALK_BUDGET_M[this.slow ? "mobility" : "normal"];
			if (walkM > budget) {
				this.warnings.push(
					`${isoDate(d)} 累计步行约 ${walkM} m，超过${this.slow ? "行动不便" : "常规"}建议值 ${budget} m，建议减少站点或借用轮椅`,
				);
			}
			if (weather && weather.condition.includes("雨")) {
				const outdoor = stops.filter((x) => !x.indoor).map((x) => x.name);
				if (outdoor.length) {
					this.warnings.push(
						`${isoDate(d)} ${weather.condition}：${outdoor.join("、")} 为户外景点，注意带伞防滑`,
					);
				}
			}
			if (weather && weather.temp_min <= 2) {
				this.notes.push(`${isoDate(d)} 最低气温 ${weather.temp_min}℃，注意保暖`);
			}
			dayPlans.push({
				index: i + 1,
				date: isoDate(d),
				weekday: `周${WEEKDAY_CN[weekday(d)] ?? ""}`,
				weather,
				start: { ...start.toDict(), time: fmt(startT) },
				end: { ...end.toDict(), time: day.end_time },
				items,
				stats: {
					stops: stops.length,
					walk_m: walkM,
					travel_min: items.reduce((sum, x) => sum + (x.type === "travel" ? x.minutes : 0), 0),
					queue_min: stops.reduce((sum, x) => sum + x.queue_min, 0),
				},
			});
		}

		for (const pid of req.must_visit) {
			if (!visited.has(pid)) {
				const poi = allPois.find((p) => p.id === pid);
				const reasons = excluded.get(pid)?.reasons;
				const why =
					reasons && reasons.length ? reasons : ["时间窗内排不下（开放时间/路程/结束时间冲突）"];
				this.warnings.push(`指定景点「${poi?.name ?? pid}」未能安排：${why.join("、")}`);
			}
		}
		// 抵达日不返程、或本地一日游但需要住宿（按前一晚入住）时住 1 晚，其余情况住 天数-1 晚
		let nights = 0;
		if (hotel) {
			nights = days === 1 && ((route && !dayTrip) || !route) ? 1 : days - 1;
			if (days === 1 && !route) {
				this.notes.push("住宿按前一晚入住 1 晚计算（当天退房、寄存行李）");
			}
		}
		const rooms = Math.ceil(groupSize(req) / 2);
		let hotelOut: Plan["hotel"] = null;
		if (hotel && nights) {
			const total = hotel.price_per_night * rooms * nights;
			hotelOut = {
				id: hotel.id,
				name: hotel.name,
				area: hotel.area,
				tier: hotel.tier,
				rating: hotel.rating,
				lat: hotel.lat,
				lng: hotel.lng,
				price_per_night: hotel.price_per_night,
				rooms,
				nights,
				cost: total,
				currency: this.currency,
				formula: `${money(hotel.price_per_night, this.currency)} × ${rooms} 间 × ${nights} 晚 = ${money(total, this.currency)}`,
				access: {
					accessible_room: Boolean(hotel.accessible_room),
					parking: Boolean(hotel.parking),
					aed: Boolean(hotel.aed),
					elevator: Boolean(hotel.elevator),
				},
				missing: hotel.missing,
				source: hotel.source,
			};
		}
		return {
			city: {
				id: this.city.id,
				name: this.city.name,
				country: this.city.country,
				currency: this.currency,
				lat: this.city.lat,
				lng: this.city.lng,
			},
			days: dayPlans,
			hotel: hotelOut,
			intercity: route ? { go, back, day_trip: dayTrip } : null,
			cost: this.costs(dayPlans, hotelOut),
			needs_coverage: this.coverage(dayPlans),
			excluded: [...excluded].filter(([, v]) => v.reasons.length).map(([id, v]) => ({ id, ...v })),
			warnings: uniq(this.warnings),
			notes: uniq(this.notes),
			sources_used: [...this.sources].toSorted(compareText),
		};
	}

	/** 核对用户声称的闭馆时间，校验用户指定的到达时间；以数据库为准，并明确指出差异。 */
	private checkClaimsAndPrefs(first: number, pois: Array<Poi>): void {
		const byId = new Map(pois.map((p) => [p.id, p]));
		const found: Array<string> = [];
		for (const c of this.req.claims) {
			const poi = byId.get(c.poi);
			if (!poi) {
				continue;
			}
			this.sources.add(poi.hours_source);
			const closed = poi.closed_weekdays.includes(weekday(first));
			if (closed || c.close !== poi.close_time) {
				const actual = closed
					? `${isoDate(first)} 为闭馆日`
					: `开放 ${poi.open_time}–${poi.close_time}、最晚入场 ${poi.last_entry}`;
				found.push(
					`你提到「${poi.name} ${c.close} 才关门」，与数据库不一致：数据库记录${actual}（${poi.hours_note}）。行程以数据库为准`,
				);
			}
		}
		const factor = PACE_FACTOR[this.req.pace] * (this.slow ? MOBILITY_FACTOR : 1);
		for (const [pid, when] of Object.entries(this.req.preferred_times)) {
			const poi = byId.get(pid);
			if (!poi) {
				continue;
			}
			const t = toMin(when);
			const dur = poi.visit_min * factor;
			if (t > toMin(poi.last_entry)) {
				found.push(
					`无法按要求 ${when} 去「${poi.name}」：最晚入场 ${poi.last_entry}、${poi.close_time} 闭馆，已改为在开放时间内安排`,
				);
			} else if (t + dur * 0.6 > toMin(poi.close_time)) {
				found.push(
					`${when} 去「${poi.name}」只能游览到 ${poi.close_time} 闭馆，时间不足，已改为更早安排`,
				);
			} else {
				this.prefs.set(pid, t);
			}
		}
		this.warnings = [...found, ...this.warnings];
	}

	private cityHub(kind: "rail" | "air" | null): Hub {
		const hubs = this.repo.hubs(this.city.id);
		const hub: HubRow | undefined = hubs.find((h) => h.kind === kind) ?? hubs[0];
		if (hub === undefined) {
			this.warnings.push(`数据库中没有${this.city.name}的车站/机场，按市中心估算`);
			return {
				name: `${this.city.name}市中心`,
				lat: this.city.lat,
				lng: this.city.lng,
				kind: kind ?? "rail",
			};
		}
		if (kind && hub.kind !== kind) {
			this.warnings.push(
				`数据库中没有${this.city.name}的${kind === "air" ? "机场" : "火车站"}，已按${hub.name}估算`,
			);
		}
		return hub;
	}

	/** 离开城市：（回酒店取行李 →）前往车站/机场 → 用户提供的车次时间。 */
	private leaveItems(
		endTime: string,
		end: Place,
		hub: Hub,
		hubPlace: Place,
		viaHotel: boolean,
	): Array<TravelItem | RestItem | WaitItem | DepartItem> {
		const req = this.req;
		const departAt = req.depart_at ?? "00:00";
		const checkin = HUB_CHECKIN_MIN[hub.kind] ?? 0;
		const items: Array<TravelItem | RestItem | WaitItem | DepartItem> = [];
		let t = toMin(endTime);
		if (viaHotel) {
			items.push({
				type: "rest",
				start: fmt(t),
				end: fmt(t + LUGGAGE_MIN),
				minutes: LUGGAGE_MIN,
				where: end.name,
				reason: "回酒店取行李、退房",
			});
			t += LUGGAGE_MIN;
			let leg = this.leg(end, hubPlace, t);
			// 时间富余时不必过早到站：在酒店休息，按「建议提前量 + 30 分钟」倒推出发
			const leaveAt = toMin(departAt) - checkin - 30 - leg.minutes;
			if (leaveAt > t + 15) {
				items.push({
					type: "wait",
					start: fmt(t),
					end: fmt(leaveAt),
					minutes: leaveAt - t,
					reason: "行李已取，在酒店大堂休息或附近自由活动",
				});
				t = leaveAt;
				leg = this.leg(end, hubPlace, t);
			}
			items.push(leg);
			t = toMin(leg.arrive);
			if (toMin(endTime) > toMin(req.hotel_by ?? "00:00") + 1) {
				this.warnings.push(`预计 ${endTime} 才能回到酒店，晚于你要求的 ${req.hotel_by ?? ""}`);
			}
		}
		const buffer = toMin(departAt) - t;
		if (buffer < checkin) {
			this.warnings.push(
				`预计 ${fmt(t)} 到达${hub.name}，距 ${departAt} 发车/起飞只有 ${buffer} 分钟，少于建议提前量 ${checkin} 分钟，请预留更多时间`,
			);
		} else {
			this.notes.push(`预计 ${fmt(t)} 到达${hub.name}，距 ${departAt} 出发还有 ${buffer} 分钟`);
		}
		items.push({
			type: "depart",
			time: departAt,
			kind: hub.kind,
			hub: hub.name,
			lat: hub.lat,
			lng: hub.lng,
			note: "出发时间由你提供，数据库未收录具体车次/航班",
		});
		for (const x of items) {
			x.phase = "leave"; // 前端据此把「抵达」行放在离开城市的步骤之前
		}
		return items;
	}

	private pool(pois: Array<Poi>, d: number): [Array<Poi>, boolean] {
		const ok = (p: Poi, strict: boolean) => {
			if (this.req.avoid.includes(p.id)) {
				return false;
			}
			const reasons = this.hardReasons(p, d, strict);
			if (this.req.must_visit.includes(p.id)) {
				// 指定景点仍受闭馆、轮椅、步行强度、停车约束（安全优先），只放宽 AED / 无障碍厕所
				return !this.hardReasons(p, d, false).length;
			}
			return !reasons.length;
		};
		const strict = pois.filter((p) => ok(p, true));
		const needsSoft = SOFT_NEEDS.some((k) => this.req.needs[k]);
		if (needsSoft && strict.length < MAX_STOPS[this.req.pace]) {
			return [pois.filter((p) => ok(p, false)), true];
		}
		return [strict, false];
	}

	private firstDeparture(deps: Array<string>): string {
		const earliest = { packed: "06:30", normal: "07:00", relaxed: "08:00" }[this.req.pace];
		return deps.find((d) => d >= earliest) ?? deps.at(-1) ?? earliest;
	}

	private costs(days: Array<DayPlan>, hotel: Plan["hotel"]): Plan["cost"] {
		const lines: Array<CostLine> = [];
		for (const day of days) {
			for (const x of day.items) {
				if (x.type === "stop" && x.ticket.total) {
					lines.push({
						category: "门票",
						label: x.name,
						amount: x.ticket.total,
						currency: x.ticket.currency,
						formula: x.ticket.formula,
					});
				} else if (x.type === "travel" && x.cost) {
					lines.push({
						category: "市内交通",
						label: `${x.from} → ${x.to}`,
						amount: x.cost,
						currency: x.currency,
						formula: x.formula,
					});
				} else if (x.type === "meal" && x.cost) {
					lines.push({
						category: "餐饮",
						label: `${x.label} · ${x.name}`,
						amount: x.cost,
						currency: x.currency,
						formula: x.formula,
					});
				} else if (x.type === "intercity" && x.source !== ESTIMATE_SOURCE) {
					// 估算班次没有票价，不计入费用（避免显示为 0 元）
					lines.push({
						category: "城际交通",
						label: `${x.mode} ${x.from} → ${x.to}`,
						amount: x.cost,
						currency: x.currency,
						formula: x.formula,
					});
				}
			}
		}
		if (hotel) {
			lines.push({
				category: "住宿",
				label: hotel.name,
				amount: hotel.cost,
				currency: hotel.currency,
				formula: hotel.formula,
			});
		}
		const totals: Record<string, number> = {};
		const byCat: Record<string, Record<string, number>> = {};
		for (const ln of lines) {
			ln.amount = pyRound1(ln.amount);
			totals[ln.currency] = pyRound1((totals[ln.currency] ?? 0) + ln.amount);
			const cat = (byCat[ln.category] ??= {});
			cat[ln.currency] = pyRound1((cat[ln.currency] ?? 0) + ln.amount);
		}
		const g = groupSize(this.req);
		return {
			lines,
			totals,
			by_category: byCat,
			per_person: Object.fromEntries(Object.entries(totals).map(([c, v]) => [c, pyRound1(v / g)])),
		};
	}

	private coverage(days: Array<DayPlan>): Plan["needs_coverage"] {
		const out: Plan["needs_coverage"] = [];
		const stops = days
			.flatMap((d) => d.items)
			.filter(
				(x): x is StopItem | MealItem =>
					(x.type === "stop" || x.type === "meal") && x.need_flags.length > 0,
			);
		for (const key of NEED_KEYS) {
			if (!this.req.needs[key]) {
				continue;
			}
			const flags = stops.flatMap((s) =>
				s.need_flags.filter((f) => f.need === key).map((f) => [s.name, f.ok] as const),
			);
			out.push({
				need: key,
				label: NEED_LABELS[key],
				covered: flags.filter(([, ok]) => ok).length,
				total: flags.length,
				missing: flags.filter(([, ok]) => !ok).map(([name]) => name),
			});
		}
		return out;
	}
}

/** 午餐后（按餐食 + 一段路程 + 15 分钟余量估算）是否仍能在最晚入场前到达，并在闭馆前完整游览。 */
function fitsAfterLunch(poi: Poi, leg: TravelItem, t: number, factor: number): boolean {
	const arrive = t + MEAL_MIN + leg.minutes + 15;
	return (
		arrive <= toMin(poi.last_entry) && arrive + poi.visit_min * factor <= toMin(poi.close_time)
	);
}

function lastDeparture(deps: Array<string>, latest: number): string | null {
	const ok = deps.filter((d) => toMin(d) <= latest);
	return ok.at(-1) ?? null;
}

export function buildPlan(repo: Repo, req: TripRequest): Plan {
	const plan = new Planner(repo, req).plan();
	plan.request = requestToDict(req);
	plan.title = makeTitle(req);
	return plan;
}

export function makeTitle(req: TripRequest): string {
	const who: Array<string> = [];
	const p = req.party;
	if (p.adults) {
		who.push(`${p.adults}成人`);
	}
	if (p.seniors) {
		who.push(`${p.seniors}老人`);
	}
	if (p.children) {
		who.push(`${p.children}儿童`);
	}
	const route = req.origin_name
		? `${req.origin_name}→${req.city_name ?? ""}`
		: (req.city_name ?? "");
	return `${route} · ${req.date ?? ""} · ${req.days}天 · ${who.join("+")}`;
}
