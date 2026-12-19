/**
 * 出发地扩充（仅 Cloudflare 版）：全国地级行政区都可以作为出发地。
 *
 * - 城市列表：定时任务调用高德「行政区域查询」（一次请求返回全国），每月刷新，存入 D1 的 origin_cities；
 *   直辖市与特别行政区按整体计为一个城市，中心坐标由 GCJ-02 换算回 WGS-84。
 * - 城际交通：数据库没有收录班次时，按两地直线距离估算高铁 / 航班的时长，假设每小时一班，
 *   让原有的城际规划逻辑照常工作；行程中标注「估算班次」，票价不估算（不编造数字）。
 */
import { amapSignature, wgs84ToGcj02 } from "./amap.ts";
import type { AmapCredentials, Fetcher } from "./amap.ts";
import type { City, HubRow, Route } from "./repo.ts";
import { prop } from "./util.ts";

export const DISTRICT_SOURCE = "src_amap_district";
export const ESTIMATE_SOURCE = "src_estimate_intercity";
const ENDPOINT = "https://restapi.amap.com/v3/config/district";
const REFRESH_AFTER_MS = 30 * 86_400_000;

export type OriginCity = {
	id: string; // cn:<adcode>
	adcode: string;
	name: string; // 简称，如 武汉
	full_name: string; // 全称，如 武汉市
	province: string;
	lat: number;
	lng: number;
	source: string;
	fetched_at: string;
};

// ---------------------------------------------------------------- 城市列表

/** GCJ-02 → WGS-84（一次迭代近似，误差约 1 米）。 */
export function gcj02ToWgs84(lat: number, lng: number): [number, number] {
	const [gLat, gLng] = wgs84ToGcj02(lat, lng);
	return [lat * 2 - gLat, lng * 2 - gLng];
}

/** 简称：去掉末尾的「市」（「延边朝鲜族自治州」「大兴安岭地区」等保留全称）。 */
export function shortName(fullName: string): string {
	for (const suffix of ["特别行政区", "市"]) {
		if (fullName.endsWith(suffix)) {
			return fullName.slice(0, -suffix.length);
		}
	}
	return fullName;
}

function toOrigin(node: unknown, province: string, fetchedAt: string): OriginCity | undefined {
	const adcode = prop(node, "adcode");
	const name = prop(node, "name");
	const center = prop(node, "center");
	if (typeof adcode !== "string" || typeof name !== "string" || typeof center !== "string") {
		return undefined;
	}
	const [lng, lat] = center.split(",").map(Number);
	if (lng === undefined || lat === undefined || !Number.isFinite(lng) || !Number.isFinite(lat)) {
		return undefined;
	}
	const [wLat, wLng] = gcj02ToWgs84(lat, lng);
	return {
		id: `cn:${adcode}`,
		adcode,
		name: shortName(name),
		full_name: name,
		province,
		lat: Number(wLat.toFixed(5)),
		lng: Number(wLng.toFixed(5)),
		source: DISTRICT_SOURCE,
		fetched_at: fetchedAt,
	};
}

const children = (node: unknown): Array<unknown> => {
	const list = prop(node, "districts");
	return Array.isArray(list) ? list : [];
};

/** 解析「行政区域查询」（keywords=中国，subdistrict=2）的返回：省 → 地级市；直辖市 / 特别行政区计为一个城市。 */
export function parseDistricts(body: unknown, fetchedAt: string): Array<OriginCity> {
	const out: Array<OriginCity> = [];
	for (const country of children(body)) {
		for (const province of children(country)) {
			const provinceName = String(prop(province, "name") ?? "");
			// 直辖市（北京市、天津市等）下面还有「北京城区」「重庆郊县」这类市级节点，整体计为一个城市；
			// 特别行政区没有下级。其余省份逐个列出地级市
			const cities = children(province).filter((c) => prop(c, "level") === "city");
			const nodes = provinceName.endsWith("市") || !cities.length ? [province] : cities;
			for (const node of nodes) {
				const origin = toOrigin(node, provinceName, fetchedAt);
				if (origin) {
					out.push(origin);
				}
			}
		}
	}
	return out;
}

/** 每月刷新一次全国城市列表（一次接口调用）；返回写入的城市数，未到刷新时间返回 0。 */
export async function refreshOrigins(
	db: D1Database,
	cred: AmapCredentials,
	fetcher: Fetcher = fetch,
	now = Date.now(),
): Promise<number> {
	const latest = await db.prepare("SELECT MAX(fetched_at) AS t FROM origin_cities").first();
	const fetched = Date.parse(String(prop(latest, "t") ?? ""));
	if (Number.isFinite(fetched) && now - fetched < REFRESH_AFTER_MS) {
		return 0;
	}
	const params: Record<string, string> = {
		key: cred.key,
		keywords: "中国",
		subdistrict: "2",
		extensions: "base",
		output: "json",
	};
	const query = new URLSearchParams({ ...params, sig: amapSignature(params, cred.secret) });
	const resp = await fetcher(`${ENDPOINT}?${query.toString()}`, {
		signal: AbortSignal.timeout(15_000),
	});
	const body: unknown = await resp.json();
	if (prop(body, "status") !== "1") {
		throw new Error(`高德返回 ${String(prop(body, "infocode"))} ${String(prop(body, "info"))}`);
	}
	const fetchedAt = new Date(now).toISOString();
	const origins = parseDistricts(body, fetchedAt);
	if (!origins.length) {
		throw new Error("行政区域查询没有返回城市");
	}
	const statements = origins.map((o) =>
		db
			.prepare(
				"INSERT INTO origin_cities (id, adcode, name, full_name, province, lat, lng, source, fetched_at)" +
					" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name," +
					" full_name = excluded.full_name, province = excluded.province, lat = excluded.lat, lng = excluded.lng," +
					" source = excluded.source, fetched_at = excluded.fetched_at",
			)
			.bind(o.id, o.adcode, o.name, o.full_name, o.province, o.lat, o.lng, o.source, o.fetched_at),
	);
	// 本次没有返回的旧条目（如行政区划调整、旧版解析留下的「北京城区」）一并删除
	statements.push(db.prepare("DELETE FROM origin_cities WHERE fetched_at <> ?").bind(fetchedAt));
	for (let i = 0; i < statements.length; i += 100) {
		await db.batch(statements.slice(i, i + 100));
	}
	return origins.length;
}

// ---------------------------------------------------------------- 城际估算

const RAIL_MAX_KM = 1200;
const RAIL_DETOUR = 1.25;
const RAIL_KMH = 250;
const RAIL_EXTRA_MIN = 20;
const AIR_KMH = 700;
const AIR_EXTRA_MIN = 30;
/** 估算班次：07:00–21:00 每小时一班 */
const HOURLY = Array.from({ length: 15 }, (_, i) => `${String(7 + i).padStart(2, "0")}:00`);

const rad = (d: number) => (d * Math.PI) / 180;
function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
	const h =
		Math.sin((rad(b.lat) - rad(a.lat)) / 2) ** 2 +
		Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin((rad(b.lng) - rad(a.lng)) / 2) ** 2;
	return 6371 * 2 * Math.asin(Math.sqrt(h));
}

export type EstimatedRoute = Route & { estimated: true; distance_km: number };

/** 出发地 → 目的地的估算线路（与数据库线路同结构，规划器可直接使用）。 */
export function estimateRoute(
	origin: { id: string; name: string; lat: number; lng: number },
	city: City,
	hubs: Array<HubRow>,
): EstimatedRoute | undefined {
	const km = distanceKm(origin, city);
	const kind = km <= RAIL_MAX_KM ? "rail" : "air";
	const toHub = hubs.find((h) => h.kind === kind) ?? hubs[0];
	if (!toHub) {
		return undefined;
	}
	const rail = kind === "rail";
	const duration = Math.round(
		rail
			? ((km * RAIL_DETOUR) / RAIL_KMH) * 60 + RAIL_EXTRA_MIN
			: (km / AIR_KMH) * 60 + AIR_EXTRA_MIN,
	);
	return {
		id: `estimate:${origin.id}:${city.id}`,
		mode: rail ? "高铁（估算）" : "航班（估算）",
		duration_min: duration,
		tz_shift_min: 0,
		from_hub: {
			id: `${origin.id}:${kind}`,
			city_id: origin.id,
			name: `${origin.name}${rail ? "站" : "机场"}`,
			kind,
			lat: origin.lat,
			lng: origin.lng,
		},
		to_hub: toHub,
		price: { adult: 0, senior: 0, child: 0 },
		currency: city.currency,
		code_prefix: rail ? "估算高铁" : "估算航班",
		source: ESTIMATE_SOURCE,
		go_departures: HOURLY,
		back_departures: HOURLY,
		estimated: true,
		distance_km: Math.round(km),
	};
}
