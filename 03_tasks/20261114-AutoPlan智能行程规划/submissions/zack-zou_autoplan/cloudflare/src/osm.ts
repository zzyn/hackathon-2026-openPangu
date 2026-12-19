/**
 * OSM 设施（仅 Cloudflare 版）：景点与餐厅周边的 AED 与无障碍厕所。
 *
 * - 数据：定时任务调用 OpenStreetMap Overpass API（无需 Key），每个城市一次请求，
 *   取景点与餐厅 500 m 内的 AED 与无障碍厕所，每月刷新，存入 D1 的 osm_facilities。
 * - 只抓取 OSM_CITIES 中的城市：东京记录丰富；国内城市 OSM 记录过少（北京 20 km 内约 5 台 AED），暂不接入。
 * - 用法：规划时为每一站附上最近的 AED / 无障碍厕所及距离。OSM 是社区数据，没有记录不代表没有，
 *   所以只作为补充证据，不改变景点筛选与「是否满足需求」的判断。
 */
import type { Fetcher } from "./amap.ts";
import type { Dataset } from "./repo.ts";
import { prop } from "./util.ts";

export const OSM_SOURCE = "src_osm";
/** 接入 OSM 设施的城市 */
export const OSM_CITIES: ReadonlyArray<string> = ["tokyo"];
/** 抓取与展示的半径（米） */
export const OSM_RADIUS_M = 500;
const REFRESH_AFTER_MS = 30 * 86_400_000;
/**
 * 依次尝试的公共实例。实测从 Cloudflare Workers 访问 overpass-api.de 返回 521、
 * private.coffee 返回 HTML 页面，所以把可用的实例排在前面，失败时换下一个。
 */
const ENDPOINTS = [
	"https://overpass.kumi.systems/api/interpreter",
	"https://maps.mail.ru/osm/tools/overpass/api/interpreter",
	"https://overpass.osm.jp/api/interpreter",
	"https://overpass-api.de/api/interpreter",
	"https://overpass.private.coffee/api/interpreter",
];
const USER_AGENT = "autoplan-cloudflare/1.0 (openPangu hackathon demo)";

export type OsmKind = "aed" | "accessible_toilet";

export type OsmFacility = {
	id: string; // 种类:OSM 元素，如 aed:node/123
	city_id: string;
	kind: OsmKind;
	name: string;
	lat: number;
	lng: number;
	source: string;
	fetched_at: string;
};

export type NearbyFacility = { name: string; distance_m: number; lat: number; lng: number };
/** 某一站周边最近的设施；半径内没有记录的种类不出现 */
export type Nearby = Partial<Record<OsmKind, NearbyFacility>> & { radius_m: number };

type Point = { lat: number; lng: number };

/** 两点间距离（米，等距圆柱近似，500 m 尺度误差可忽略）。 */
export function distanceM(a: Point, b: Point): number {
	const rad = Math.PI / 180;
	const x = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
	const y = (b.lat - a.lat) * rad;
	return 6_371_000 * Math.hypot(x, y);
}

/** 需要查询周边设施的地点：该城市的景点与餐厅。 */
export function osmPoints(data: Dataset, cityId: string): Array<Point> {
	return [...data.pois, ...data.restaurants]
		.filter((p) => p.city_id === cityId)
		.map((p) => ({ lat: p.lat, lng: p.lng }));
}

/** Overpass 查询：每个地点周边的 AED 与无障碍厕所（节点、路径、关系都取中心点）。 */
export function overpassQuery(points: Array<Point>, radius = OSM_RADIUS_M): string {
	const parts = points.flatMap(({ lat, lng }) => {
		const around = `(around:${radius},${lat},${lng})`;
		return [
			`nwr${around}[emergency=defibrillator];`,
			`nwr${around}[amenity=toilets][wheelchair~"^(yes|limited|designated)$"];`,
			`nwr${around}["toilets:wheelchair"~"^(yes|designated)$"];`,
		];
	});
	return `[out:json][timeout:90];(${parts.join("")});out center tags;`;
}

function tagText(tags: unknown, key: string): string {
	const v = prop(tags, key);
	return typeof v === "string" ? v.trim() : "";
}

/** 解析 Overpass 返回的元素；同一元素既是 AED 又是无障碍厕所时各记一条。 */
export function parseOverpass(
	body: unknown,
	cityId: string,
	fetchedAt: string,
): Array<OsmFacility> {
	const elements = prop(body, "elements");
	if (!Array.isArray(elements)) {
		throw new Error("Overpass 返回格式错误");
	}
	const out = new Map<string, OsmFacility>();
	for (const el of elements) {
		const tags = prop(el, "tags");
		const center: unknown = prop(el, "center") ?? el;
		const lat = prop(center, "lat");
		const lng = prop(center, "lon");
		const type = prop(el, "type");
		const id = prop(el, "id");
		if (typeof lat !== "number" || typeof lng !== "number" || typeof type !== "string") {
			continue;
		}
		const kinds: Array<OsmKind> = [];
		if (tagText(tags, "emergency") === "defibrillator") {
			kinds.push("aed");
		}
		const toilet =
			(tagText(tags, "amenity") === "toilets" &&
				/^(yes|limited|designated)$/.test(tagText(tags, "wheelchair"))) ||
			/^(yes|designated)$/.test(tagText(tags, "toilets:wheelchair"));
		if (toilet) {
			kinds.push("accessible_toilet");
		}
		const name =
			tagText(tags, "name:zh") ||
			tagText(tags, "name") ||
			tagText(tags, "defibrillator:location") ||
			tagText(tags, "operator");
		for (const kind of kinds) {
			const key = `${kind}:${type}/${String(id)}`;
			out.set(key, {
				id: key,
				city_id: cityId,
				kind,
				name,
				lat,
				lng,
				source: OSM_SOURCE,
				fetched_at: fetchedAt,
			});
		}
	}
	return [...out.values()];
}

/** 依次尝试各实例，返回解析后的设施。 */
async function fetchOverpass(
	query: string,
	fetcher: Fetcher,
	cityId: string,
	fetchedAt: string,
): Promise<Array<OsmFacility>> {
	const errors: Array<string> = [];
	for (const endpoint of ENDPOINTS) {
		try {
			const resp = await fetcher(endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
				body: new URLSearchParams({ data: query }).toString(),
				signal: AbortSignal.timeout(100_000),
			});
			const type = resp.headers.get("Content-Type") ?? "";
			if (!resp.ok || !type.includes("json")) {
				const head = (await resp.text()).slice(0, 80).replaceAll(/\s+/g, " ");
				errors.push(`${new URL(endpoint).host} HTTP ${resp.status} ${type} ${head}`);
				continue;
			}
			const body: unknown = await resp.json();
			return parseOverpass(body, cityId, fetchedAt);
		} catch (error) {
			errors.push(`${new URL(endpoint).host} ${String(error)}`);
		}
	}
	throw new Error(`Overpass 不可用：${errors.join("；")}`);
}

/**
 * 每月刷新一次 OSM 设施（每个城市一次请求）；返回各城市写入的条数，未到刷新时间的城市不出现。
 * 某城市失败时抛错前已刷新的城市保留。
 */
export async function refreshOsm(
	db: D1Database,
	data: Dataset,
	fetcher: Fetcher = fetch,
	now = Date.now(),
): Promise<Record<string, number>> {
	const report: Record<string, number> = {};
	for (const cityId of OSM_CITIES) {
		const points = osmPoints(data, cityId);
		if (!points.length) {
			continue;
		}
		const latest = await db
			.prepare("SELECT MAX(fetched_at) AS t FROM osm_facilities WHERE city_id = ?")
			.bind(cityId)
			.first();
		const fetched = Date.parse(String(prop(latest, "t") ?? ""));
		if (Number.isFinite(fetched) && now - fetched < REFRESH_AFTER_MS) {
			continue;
		}
		const fetchedAt = new Date(now).toISOString();
		const facilities = await fetchOverpass(overpassQuery(points), fetcher, cityId, fetchedAt);
		const statements = facilities.map((f) =>
			db
				.prepare(
					"INSERT INTO osm_facilities (id, city_id, kind, name, lat, lng, source, fetched_at)" +
						" VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name," +
						" lat = excluded.lat, lng = excluded.lng, fetched_at = excluded.fetched_at",
				)
				.bind(f.id, f.city_id, f.kind, f.name, f.lat, f.lng, f.source, f.fetched_at),
		);
		// 本次没有返回的旧条目（OSM 中已删除或改了标签）一并删除（结果为空时下个周期会重新抓取）
		statements.push(
			db
				.prepare("DELETE FROM osm_facilities WHERE city_id = ? AND fetched_at <> ?")
				.bind(cityId, fetchedAt),
		);
		for (let i = 0; i < statements.length; i += 100) {
			await db.batch(statements.slice(i, i + 100));
		}
		report[cityId] = facilities.length;
	}
	return report;
}

/** 某地点半径内最近的 AED 与无障碍厕所；都没有时返回 undefined。 */
export function nearestFacilities(
	facilities: Array<OsmFacility>,
	at: Point,
	radius = OSM_RADIUS_M,
): Nearby | undefined {
	const nearby: Nearby = { radius_m: radius };
	let found = false;
	for (const f of facilities) {
		const d = Math.round(distanceM(at, f));
		const best = nearby[f.kind];
		if (d <= radius && (!best || d < best.distance_m)) {
			nearby[f.kind] = { name: f.name, distance_m: d, lat: f.lat, lng: f.lng };
			found = true;
		}
	}
	return found ? nearby : undefined;
}
