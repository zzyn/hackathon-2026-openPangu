/**
 * 实时天气：从 Open-Meteo 获取各目的地城市今天起 16 天的逐日预报，缓存到 D1 的 weather 表。
 *
 * - 规划器仍然只读数据库（Repo），本模块在每次请求开始时保证缓存足够新：超过 3 小时才重新抓取，
 *   4 个城市合并成一次请求；抓取失败时沿用已有数据，不影响规划。
 * - 每行写明来源 src_open_meteo 与抓取时间（见 migrations/0002_live_weather.sql），保持「每个数字可追溯」。
 * - 天气现象由 WMO 天气代码换算为中文（含「雨」字的才算雨天，与规划器的雨天判断一致），
 *   风力等级由最大风速按蒲福风级换算。
 */
import type { Dataset, WeatherRow } from "./repo.ts";
import { errorMessage, prop } from "./util.ts";

export const WEATHER_SOURCE = "src_open_meteo";
const ENDPOINT = "https://api.open-meteo.com/v1/forecast";
const FORECAST_DAYS = 16;
const MAX_AGE_MS = 3 * 3_600_000;
const TIMEOUT_MS = 5000;
const DAILY = [
	"weather_code",
	"temperature_2m_max",
	"temperature_2m_min",
	"precipitation_probability_max",
	"wind_speed_10m_max",
] as const;

/** WMO 天气代码 → 中文天气现象（https://open-meteo.com/en/docs 的 WMO Weather interpretation codes）。 */
const WMO: Record<number, string> = {
	0: "晴",
	1: "晴间多云",
	2: "多云",
	3: "阴",
	45: "雾",
	48: "冻雾",
	51: "小毛毛雨",
	53: "毛毛雨",
	55: "大毛毛雨",
	56: "冻毛毛雨",
	57: "冻毛毛雨",
	61: "小雨",
	63: "中雨",
	65: "大雨",
	66: "冻雨",
	67: "冻雨",
	71: "小雪",
	73: "中雪",
	75: "大雪",
	77: "米雪",
	80: "阵雨",
	81: "中阵雨",
	82: "强阵雨",
	85: "阵雪",
	86: "强阵雪",
	95: "雷阵雨",
	96: "雷阵雨伴冰雹",
	99: "强雷阵雨伴冰雹",
};

export function weatherCondition(code: number): string {
	return WMO[code] ?? `天气代码 ${code}`;
}

/** 蒲福风级：km/h 上限（含）→ 等级。 */
const BEAUFORT_KMH = [1, 5, 11, 19, 28, 38, 49, 61, 74, 88, 102, 117];

export function beaufort(kmh: number): number {
	const level = BEAUFORT_KMH.findIndex((limit) => kmh <= limit);
	return level === -1 ? 12 : level;
}

type CityPoint = { id: string; lat: number; lng: number };

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** 某城市的缓存是否足够新：已有今天的实时数据，且抓取时间在 3 小时内。 */
function isFresh(rows: Array<WeatherRow>, cityId: string, today: string, now: number): boolean {
	const live = rows.find(
		(w) => w.city_id === cityId && w.date === today && w.source === WEATHER_SOURCE,
	);
	const fetched = live?.fetched_at ? Date.parse(live.fetched_at) : Number.NaN;
	return Number.isFinite(fetched) && now - fetched < MAX_AGE_MS;
}

const asNumbers = (value: unknown): Array<number | null> =>
	Array.isArray(value) ? value.map((v) => (typeof v === "number" ? v : null)) : [];
const asStrings = (value: unknown): Array<string> =>
	Array.isArray(value) ? value.map((v) => (typeof v === "string" ? v : "")) : [];

/** 把一个城市的 Open-Meteo 响应换算成 weather 表的行；字段缺失的日期不写入（宁缺勿编）。 */
export function toWeatherRows(
	cityId: string,
	location: unknown,
	fetchedAt: string,
): Array<WeatherRow> {
	const daily =
		typeof location === "object" && location !== null && "daily" in location
			? location.daily
			: undefined;
	if (typeof daily !== "object" || daily === null) {
		return [];
	}
	const field = (key: string) => prop(daily, key);
	const dates = asStrings(field("time"));
	const [codes, tMax, tMin, precip, wind] = DAILY.map((k) => asNumbers(field(k)));
	const rows: Array<WeatherRow> = [];
	dates.forEach((date, i) => {
		const values = [codes?.[i], tMax?.[i], tMin?.[i], precip?.[i], wind?.[i]];
		if (!date || values.some((v) => v === null || v === undefined)) {
			return;
		}
		const [code = 0, hi = 0, lo = 0, rain = 0, kmh = 0] = values.map(Number);
		rows.push({
			city_id: cityId,
			date,
			condition: weatherCondition(code),
			temp_min: Math.round(lo),
			temp_max: Math.round(hi),
			precip_prob: Math.round(rain),
			wind_level: beaufort(kmh),
			source: WEATHER_SOURCE,
			fetched_at: fetchedAt,
		});
	});
	return rows;
}

/**
 * 保证各目的地城市的实时天气缓存足够新，返回合并了最新天气的数据集。
 * today 为北京时间的真实今天（与请求里用于复现评测的基准日期无关）。
 */
export async function refreshWeather(
	db: D1Database,
	data: Dataset,
	today: string,
	fetcher: Fetcher = fetch,
	now = Date.now(),
): Promise<Dataset> {
	const cities: Array<CityPoint> = data.cities.filter((c) => !c.origin_only);
	const stale = cities.filter((c) => !isFresh(data.weather, c.id, today, now));
	if (!stale.length) {
		return data;
	}
	const fetchedAt = new Date(now).toISOString();
	let rows: Array<WeatherRow>;
	try {
		const params = new URLSearchParams({
			latitude: stale.map((c) => c.lat).join(","),
			longitude: stale.map((c) => c.lng).join(","),
			daily: DAILY.join(","),
			timezone: "auto",
			forecast_days: String(FORECAST_DAYS),
		});
		const resp = await fetcher(`${ENDPOINT}?${params.toString()}`, {
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!resp.ok) {
			throw new Error(`HTTP ${resp.status}`);
		}
		const body: unknown = await resp.json();
		// 只查一个城市时返回对象，多个城市时返回数组
		const locations: Array<unknown> = Array.isArray(body) ? body : [body];
		rows = stale.flatMap((c, i) => toWeatherRows(c.id, locations[i], fetchedAt));
	} catch (error) {
		console.warn(`Open-Meteo 天气获取失败，沿用缓存：${errorMessage(error)}`);
		return data;
	}
	if (!rows.length) {
		return data;
	}
	await db.batch(
		rows.map((w) =>
			db
				.prepare(
					"INSERT INTO weather (city_id, date, condition, temp_min, temp_max, precip_prob, wind_level, source, fetched_at)" +
						" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (city_id, date) DO UPDATE SET" +
						" condition = excluded.condition, temp_min = excluded.temp_min, temp_max = excluded.temp_max," +
						" precip_prob = excluded.precip_prob, wind_level = excluded.wind_level, source = excluded.source," +
						" fetched_at = excluded.fetched_at",
				)
				.bind(
					w.city_id,
					w.date,
					w.condition,
					w.temp_min,
					w.temp_max,
					w.precip_prob,
					w.wind_level,
					w.source,
					w.fetched_at,
				),
		),
	);
	const fresh = new Set(rows.map((w) => `${w.city_id}|${w.date}`));
	return {
		...data,
		weather: [...data.weather.filter((w) => !fresh.has(`${w.city_id}|${w.date}`)), ...rows],
	};
}
