/**
 * 航班 / 酒店查询接口（模拟数据源），按 Python 版 code/travel_data.py 逐行移植。
 *
 * 数据为确定性模拟：同样的城市与日期总是返回同样的结果，且与 Python 版逐条一致
 * （随机数见 pyrandom.ts，比对见 test/parity.test.ts）。
 */
import { PyRandom } from "./pyrandom.ts";
import { WEEKDAY_CN, isoDate, parseIsoDate, pyRound, weekday } from "./util.ts";

interface CityInfo {
	iata: string;
	lat: number;
	lon: number;
	tier1: boolean;
}

const city = (iata: string, lat: number, lon: number, tier1 = false): CityInfo => ({
	iata,
	lat,
	lon,
	tier1,
});

// 城市 -> (IATA 代码, 纬度, 经度, 是否一线城市)；顺序与 Python 版一致（影响解析时的匹配顺序）
export const CITIES = new Map<string, CityInfo>([
	["北京", city("PEK", 39.9, 116.4, true)],
	["上海", city("SHA", 31.23, 121.47, true)],
	["广州", city("CAN", 23.13, 113.26, true)],
	["深圳", city("SZX", 22.54, 114.06, true)],
	["杭州", city("HGH", 30.27, 120.15)],
	["南京", city("NKG", 32.06, 118.8)],
	["成都", city("CTU", 30.57, 104.07)],
	["重庆", city("CKG", 29.56, 106.55)],
	["武汉", city("WUH", 30.59, 114.31)],
	["西安", city("XIY", 34.34, 108.94)],
	["大连", city("DLC", 38.91, 121.61)],
	["青岛", city("TAO", 36.07, 120.38)],
	["厦门", city("XMN", 24.48, 118.09)],
	["长沙", city("CSX", 28.23, 112.94)],
	["昆明", city("KMG", 25.04, 102.71)],
	["天津", city("TSN", 39.13, 117.2)],
	["沈阳", city("SHE", 41.81, 123.43)],
	["哈尔滨", city("HRB", 45.8, 126.53)],
	["郑州", city("CGO", 34.75, 113.62)],
	["三亚", city("SYX", 18.25, 109.51)],
]);

// 常用别称（单字别称只在紧跟“去/到/从”等动词时生效，见 trip-parser.ts）
export const ALIASES = new Map<string, string>([
	["帝都", "北京"],
	["魔都", "上海"],
	["京", "北京"],
	["沪", "上海"],
	["蓉", "成都"],
	["渝", "重庆"],
]);

const DISTRICTS = new Map<string, Array<string>>([
	["北京", ["国贸", "中关村", "望京", "首都机场", "西单"]],
	["上海", ["陆家嘴", "静安寺", "虹桥枢纽", "人民广场", "徐家汇"]],
	["广州", ["珠江新城", "天河体育中心", "琶洲会展", "白云机场", "北京路"]],
	["深圳", ["福田CBD", "南山科技园", "宝安机场", "罗湖口岸", "前海"]],
	["成都", ["春熙路", "天府新区", "高新区", "双流机场", "宽窄巷子"]],
	["重庆", ["解放碑", "观音桥", "江北机场", "两江新区", "沙坪坝"]],
	["大连", ["星海广场", "人民路", "周水子机场", "高新园区", "青泥洼桥"]],
]);
const DEFAULT_DISTRICTS = ["市中心", "高新区", "机场", "高铁站", "会展中心"];

const AIRLINES: ReadonlyArray<readonly [string, string]> = [
	["CA", "中国国航"],
	["MU", "东方航空"],
	["CZ", "南方航空"],
	["HU", "海南航空"],
	["ZH", "深圳航空"],
	["3U", "四川航空"],
	["MF", "厦门航空"],
	["9C", "春秋航空"],
];

interface TierInfo {
	low: number;
	high: number;
	stars: number;
	suffixes: Array<string>;
}

// 档次 -> (每晚基础价区间, 星级, 名称后缀)
const HOTEL_TIERS = new Map<string, TierInfo>([
	["经济型", { low: 160, high: 280, stars: 2, suffixes: ["快捷酒店", "精选酒店", "商旅酒店"] }],
	["舒适型", { low: 280, high: 480, stars: 3, suffixes: ["商务酒店", "智选酒店", "城市酒店"] }],
	["高档型", { low: 480, high: 900, stars: 4, suffixes: ["国际酒店", "大酒店", "假日酒店"] }],
	["豪华型", { low: 900, high: 1800, stars: 5, suffixes: ["君悦酒店", "丽景酒店", "华府酒店"] }],
]);
const TIER_ORDER = [...HOTEL_TIERS.keys()];

const AIRPORT_FEE = 50; // 机建费
export const HIGH_SPEED_RAIL_KM = 300; // 低于此距离提示可考虑高铁

/** 查询参数不合法，message 可直接反馈给模型或用户。 */
export class DataError extends Error {}

export interface Flight {
	flight_no: string;
	airline: string;
	origin: string;
	destination: string;
	date: string;
	depart_time: string;
	arrive_time: string;
	duration_min: number;
	price: number; // 经济舱含机建，元
	seats_left: number;
}

export interface Hotel {
	hotel_id: string;
	name: string;
	tier: string;
	stars: number;
	rating: number;
	district: string;
	price_per_night: number;
	nights: number;
	total_price: number;
}

const cityNames = () => [...CITIES.keys()].join("、");

export function normalizeCity(name: unknown): string {
	if (typeof name !== "string") {
		throw new DataError(`城市名不合法：${String(name)}`);
	}
	const trimmed = name.trim();
	const base = trimmed.endsWith("市") ? trimmed.slice(0, -1) : trimmed;
	const found = CITIES.has(base) ? base : ALIASES.get(base);
	if (found === undefined) {
		throw new DataError(`暂不支持的城市：${base}（支持：${cityNames()}）`);
	}
	return found;
}

function cityInfo(name: string): CityInfo {
	const info = CITIES.get(name);
	if (!info) {
		throw new DataError(`暂不支持的城市：${name}`);
	}
	return info;
}

export function parseDate(value: unknown): number {
	const t = parseIsoDate(String(value));
	if (t === undefined) {
		throw new DataError(`日期格式应为 YYYY-MM-DD：${String(value)}`);
	}
	return t;
}

const radians = (deg: number) => (deg * Math.PI) / 180;

/** 两城市大圆距离（km）。 */
export function distanceKm(a: string, b: string): number {
	const ca = cityInfo(a);
	const cb = cityInfo(b);
	const p1 = radians(ca.lat);
	const p2 = radians(cb.lat);
	const h =
		Math.sin((p2 - p1) / 2) ** 2 +
		Math.cos(p1) * Math.cos(p2) * Math.sin(radians(cb.lon - ca.lon) / 2) ** 2;
	return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** 查询飞往 city 的航班，按价格升序。origin 为空时默认从北京出发。 */
export function searchFlight(cityName: unknown, date: unknown, origin?: unknown): Array<Flight> {
	const dest = normalizeCity(cityName);
	const src = origin ? normalizeCity(origin) : "北京";
	if (src === dest) {
		throw new DataError("出发城市与到达城市相同");
	}
	const day = parseDate(date);
	const dayIso = isoDate(day);

	const dist = distanceKm(src, dest);
	const fullFare = 400 + dist * 0.75;
	const weekend = weekday(day) >= 5;
	// 周末：基础溢价 30%，且低折扣舱位少
	const [discountLow, discountHigh] = weekend ? [0.6, 1] : [0.45, 0.95];
	const premium = weekend ? 1.3 : 1;
	const duration = Math.trunc((dist / 750) * 60 + 35);

	const rng = PyRandom.fromParts("flight", src, dest, dayIso);
	const flights: Array<Flight> = [];
	const used = new Set<string>();
	for (let n = rng.randint(6, 9); n > 0; n--) {
		const [code, airline] = rng.choice(AIRLINES);
		const number = `${code}${rng.randint(1000, 9999)}`;
		if (used.has(number)) {
			continue;
		}
		used.add(number);
		const depart = 6 * 60 + 30 + rng.randrange(0, 15 * 60 + 30, 5); // 06:30 ~ 22:00
		const arrive = depart + duration + rng.choice([0, 5, 10, 15]);
		let price = fullFare * rng.uniform(discountLow, discountHigh) * premium;
		if (depart < 8 * 60 || depart >= 21 * 60) {
			price *= 0.85; // 早晚班机更便宜
		}
		flights.push({
			flight_no: number,
			airline,
			origin: src,
			destination: dest,
			date: dayIso,
			depart_time: hhmm(depart),
			arrive_time: hhmm(arrive) + (arrive >= 24 * 60 ? "+1" : ""),
			duration_min: arrive - depart,
			price: pyRound(price / 10) * 10 + AIRPORT_FEE,
			seats_left: rng.randint(1, 30),
		});
	}
	return flights.toSorted(
		(a, b) => a.price - b.price || compareStrings(a.depart_time, b.depart_time),
	);
}

/** 查询 city 的酒店，按每晚价格升序。nights 为入住晚数。 */
export function searchHotel(cityName: unknown, checkin: unknown, nights: unknown): Array<Hotel> {
	const dest = normalizeCity(cityName);
	const day = parseDate(checkin);
	const n = toInt(nights);
	if (n === undefined) {
		throw new DataError(`入住晚数不合法：${String(nights)}`);
	}
	if (n < 1 || n > 30) {
		throw new DataError(`入住晚数应在 1~30 之间：${n}`);
	}

	const info = cityInfo(dest);
	const districts = DISTRICTS.get(dest) ?? DEFAULT_DISTRICTS;
	const rng = PyRandom.fromParts("hotel", dest); // 酒店清单只与城市有关
	const priceRng = PyRandom.fromParts("hotel-price", dest, isoDate(day));
	const hotels: Array<Hotel> = [];
	[...TIER_ORDER, ...TIER_ORDER].forEach((tier, i) => {
		const t = HOTEL_TIERS.get(tier);
		if (!t) {
			return;
		}
		const district = districts[i % districts.length] ?? "";
		const base = rng.uniform(t.low, t.high) * (info.tier1 ? 1.3 : 1);
		const price = pyRound((base * priceRng.uniform(0.9, 1.1)) / 10) * 10;
		hotels.push({
			hotel_id: `H${info.iata}${String(i + 1).padStart(2, "0")}`,
			name: `${dest}${district}${rng.choice(t.suffixes)}`,
			tier,
			stars: t.stars,
			rating: Number(rng.uniform(3.9 + t.stars * 0.1, 4.4 + t.stars * 0.1).toFixed(1)),
			district,
			price_per_night: price,
			nights: n,
			total_price: price * n,
		});
	});
	return hotels.toSorted((a, b) => a.price_per_night - b.price_per_night || b.rating - a.rating);
}

/** Python int()：接受整数、数字字符串，小数向零截断；其余返回 undefined。 */
export function toInt(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) {
		return Math.trunc(value);
	}
	if (typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value)) {
		return Number.parseInt(value, 10);
	}
	return undefined;
}

function hhmm(minutes: number): string {
	const m = minutes % (24 * 60);
	return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

function compareStrings(a: string, b: string): number {
	if (a < b) {
		return -1;
	}
	return a > b ? 1 : 0;
}

export function weekdayLabel(t: number): string {
	return `周${WEEKDAY_CN[weekday(t)] ?? ""}`;
}
