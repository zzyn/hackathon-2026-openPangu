/**
 * 高德路径规划（仅 Cloudflare 版，覆盖国内目的地城市）。
 *
 * 规划器一次规划要计算上百段路程，不能逐段调用接口，因此预先算好「地点 × 地点」的距离矩阵：
 * - 定时任务（scheduled）分批调用高德「距离测量」接口（一个终点、最多 100 个起点，驾车 type=1 / 步行 type=3），
 *   结果写入 D1 的 route_matrix，route_jobs 记录每个「终点 × 方式」的抓取时间，每月刷新一次；
 * - 规划时按城市读入矩阵（Repo.attachRoutes），两地有数据就用真实路程与耗时，否则回退到原来的估算。
 *
 * Key 与数字签名私钥存放在 Worker 的 Secret（AMAP_KEY / AMAP_SECRET），不出现在代码与仓库中。
 * 数据库坐标为 WGS-84，请求高德前转换为 GCJ-02。
 */
import type { Dataset } from "./repo.ts";
import { errorMessage, prop } from "./util.ts";

export const ROUTE_SOURCE = "src_amap_route";
export type RouteMode = "drive" | "walk";
export const ROUTE_MODES: Array<RouteMode> = ["drive", "walk"];
const AMAP_TYPE: Record<RouteMode, string> = { drive: "1", walk: "3" };
const ENDPOINT = "https://restapi.amap.com/v3/distance";
const REFRESH_AFTER_MS = 30 * 86_400_000; // 每月刷新
const RETRY_AFTER_ERROR_MS = 3_600_000; // 出错的任务 1 小时后再试
/** Workers 免费版每次调用最多 50 个外部子请求，留出余量 */
export const MAX_CALLS_PER_RUN = 40;
/** 高德个人开发者并发上限为每秒 3 次：相邻两次调用至少间隔 350 毫秒 */
const CALL_INTERVAL_MS = 350;
const TIMEOUT_MS = 8000;

export type AmapCredentials = { key: string; secret: string };
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

// ---------------------------------------------------------------- 地点

export type RoutePlace = { key: string; lat: number; lng: number };

export const centerKey = (cityId: string) => `center:${cityId}`;

/** 只为国内的目的地城市建矩阵（高德不覆盖境外城市）。 */
export function routeCities(data: Dataset): Array<string> {
	return data.cities.filter((c) => !c.origin_only && c.country === "中国").map((c) => c.id);
}

/** 某城市参与路程矩阵的地点：景点、餐厅、酒店、车站 / 机场、市中心（规划器用到的全部地点）。 */
export function routePlaces(data: Dataset, cityId: string): Array<RoutePlace> {
	const city = data.cities.find((c) => c.id === cityId);
	if (!city) {
		return [];
	}
	return [
		...data.pois
			.filter((p) => p.city_id === cityId)
			.map((p) => ({ key: p.id, lat: p.lat, lng: p.lng })),
		...data.restaurants
			.filter((r) => r.city_id === cityId)
			.map((r) => ({ key: r.id, lat: r.lat, lng: r.lng })),
		...data.hotels
			.filter((h) => h.city_id === cityId)
			.map((h) => ({ key: h.id, lat: h.lat, lng: h.lng })),
		...data.hubs
			.filter((h) => h.city_id === cityId)
			.map((h) => ({ key: h.id, lat: h.lat, lng: h.lng })),
		{ key: centerKey(cityId), lat: city.lat, lng: city.lng },
	];
}

// ---------------------------------------------------------------- 坐标与签名

/** WGS-84 → GCJ-02（与前端 route-map.tsx 的转换一致）。 */
export function wgs84ToGcj02(lat: number, lng: number): [number, number] {
	const a = 6_378_245;
	const ee = 0.006693421622965943;
	const x = lng - 105;
	const y = lat - 35;
	let dLat =
		-100 +
		2 * x +
		3 * y +
		0.2 * y * y +
		0.1 * x * y +
		0.2 * Math.sqrt(Math.abs(x)) +
		((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3 +
		((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3 +
		((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
	let dLng =
		300 +
		x +
		2 * y +
		0.1 * x * x +
		0.1 * x * y +
		0.1 * Math.sqrt(Math.abs(x)) +
		((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3 +
		((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3 +
		((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
	const radLat = (lat / 180) * Math.PI;
	let magic = Math.sin(radLat);
	magic = 1 - ee * magic * magic;
	const sqrtMagic = Math.sqrt(magic);
	dLat = (dLat * 180) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
	dLng = (dLng * 180) / ((a / sqrtMagic) * Math.cos(radLat) * Math.PI);
	return [lat + dLat, lng + dLng];
}

/** 高德坐标参数：经度在前，保留 6 位小数。 */
const amapPoint = (p: RoutePlace) => {
	const [lat, lng] = wgs84ToGcj02(p.lat, p.lng);
	return `${lng.toFixed(6)},${lat.toFixed(6)}`;
};

/** 高德数字签名：参数按名称升序拼成 k=v&k=v（值不做 URL 编码），末尾接私钥，取 MD5。 */
export function amapSignature(params: Record<string, string>, secret: string): string {
	const text = Object.keys(params)
		.toSorted()
		.map((k) => `${k}=${params[k] ?? ""}`)
		.join("&");
	return md5Hex(text + secret);
}

// ---------------------------------------------------------------- 刷新矩阵（定时任务）

export type RouteRow = {
	city_id: string;
	mode: RouteMode;
	from_key: string;
	to_key: string;
	distance_m: number;
	duration_s: number;
	source: string;
	fetched_at: string;
};

type Job = { cityId: string; mode: RouteMode; to: RoutePlace; origins: Array<RoutePlace> };

/** 一个终点的距离测量：返回各起点到该终点的路程；失败时抛错（交给调用方记录）。 */
async function measure(
	job: Job,
	cred: AmapCredentials,
	fetcher: Fetcher,
	fetchedAt: string,
): Promise<Array<RouteRow>> {
	const params: Record<string, string> = {
		key: cred.key,
		origins: job.origins.map(amapPoint).join("|"),
		destination: amapPoint(job.to),
		type: AMAP_TYPE[job.mode],
		output: "json",
	};
	const query = new URLSearchParams({ ...params, sig: amapSignature(params, cred.secret) });
	const resp = await fetcher(`${ENDPOINT}?${query.toString()}`, {
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!resp.ok) {
		throw new Error(`HTTP ${resp.status}`);
	}
	const body: unknown = await resp.json();
	if (prop(body, "status") !== "1") {
		throw new Error(`高德返回 ${String(prop(body, "infocode"))} ${String(prop(body, "info"))}`);
	}
	const results = prop(body, "results");
	const rows: Array<RouteRow> = [];
	for (const r of Array.isArray(results) ? results : []) {
		// origin_id 从 1 开始，对应 origins 的顺序
		const origin = job.origins[Number(prop(r, "origin_id")) - 1];
		const distance = Number(prop(r, "distance"));
		const duration = Number(prop(r, "duration"));
		// 单条失败（如步行超出可测距离）时高德返回 code / 空值：不入库，规划时回退到估算
		if (
			!origin ||
			prop(r, "code") !== undefined ||
			!Number.isFinite(distance) ||
			!Number.isFinite(duration) ||
			distance <= 0
		) {
			continue;
		}
		rows.push({
			city_id: job.cityId,
			mode: job.mode,
			from_key: origin.key,
			to_key: job.to.key,
			distance_m: Math.round(distance),
			duration_s: Math.round(duration),
			source: ROUTE_SOURCE,
			fetched_at: fetchedAt,
		});
	}
	return rows;
}

export type RefreshReport = {
	pending: number;
	done: number;
	failed: number;
	rows: number;
	stopped?: string;
};

/**
 * 分批刷新路程矩阵：找出缺失、超过一个月或上次出错满 1 小时的「终点 × 方式」任务，本次最多处理 maxCalls 个。
 * 遇到额度或鉴权类错误时停止本次刷新，下次定时任务再继续。
 */
export async function refreshRoutes(
	db: D1Database,
	data: Dataset,
	cred: AmapCredentials,
	fetcher: Fetcher = fetch,
	now = Date.now(),
	maxCalls = MAX_CALLS_PER_RUN,
	intervalMs = CALL_INTERVAL_MS,
): Promise<RefreshReport> {
	const { results } = await db
		.prepare("SELECT city_id, mode, to_key, fetched_at, last_error FROM route_jobs")
		.all();
	const state = new Map(
		results.map((r) => [
			`${String(prop(r, "city_id"))}|${String(prop(r, "mode"))}|${String(prop(r, "to_key"))}`,
			r,
		]),
	);
	const due: Array<Job> = [];
	for (const cityId of routeCities(data)) {
		const places = routePlaces(data, cityId);
		for (const mode of ROUTE_MODES) {
			for (const to of places) {
				const job = state.get(`${cityId}|${mode}|${to.key}`);
				const fetched = Date.parse(String(prop(job, "fetched_at") ?? ""));
				const failedRecently =
					prop(job, "last_error") &&
					Number.isFinite(fetched) &&
					now - fetched < RETRY_AFTER_ERROR_MS;
				if (
					(Number.isFinite(fetched) &&
						now - fetched < REFRESH_AFTER_MS &&
						!prop(job, "last_error")) ||
					failedRecently
				) {
					continue;
				}
				due.push({ cityId, mode, to, origins: places.filter((p) => p.key !== to.key) });
			}
		}
	}
	const report: RefreshReport = { pending: due.length, done: 0, failed: 0, rows: 0 };
	const fetchedAt = new Date(now).toISOString();
	for (const [index, job] of due.slice(0, maxCalls).entries()) {
		if (index && intervalMs) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, intervalMs);
			});
		}
		let rows: Array<RouteRow> = [];
		let error: string | null = null;
		try {
			rows = await measure(job, cred, fetcher, fetchedAt);
		} catch (error_) {
			error = errorMessage(error_).slice(0, 200);
		}
		const statements = rows.map((r) =>
			db
				.prepare(
					"INSERT INTO route_matrix (city_id, mode, from_key, to_key, distance_m, duration_s, source, fetched_at)" +
						" VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (city_id, mode, from_key, to_key) DO UPDATE SET" +
						" distance_m = excluded.distance_m, duration_s = excluded.duration_s, source = excluded.source," +
						" fetched_at = excluded.fetched_at",
				)
				.bind(
					r.city_id,
					r.mode,
					r.from_key,
					r.to_key,
					r.distance_m,
					r.duration_s,
					r.source,
					r.fetched_at,
				),
		);
		statements.push(
			db
				.prepare(
					"INSERT INTO route_jobs (city_id, mode, to_key, fetched_at, last_error) VALUES (?, ?, ?, ?, ?)" +
						" ON CONFLICT (city_id, mode, to_key) DO UPDATE SET fetched_at = excluded.fetched_at, last_error = excluded.last_error",
				)
				.bind(job.cityId, job.mode, job.to.key, fetchedAt, error),
		);
		await db.batch(statements);
		if (error) {
			report.failed += 1;
			console.warn(`高德距离测量失败（${job.cityId} ${job.mode} → ${job.to.key}）：${error}`);
			// 额度用完、Key 或签名无效时继续请求没有意义
			if (/LIMIT|INVALID|SIGNATURE|KEY|10001|10003|10004|10044|10045/i.test(error)) {
				report.stopped = error;
				break;
			}
		} else {
			report.done += 1;
			report.rows += rows.length;
		}
	}
	return report;
}

// ---------------------------------------------------------------- 规划时读取

export type RouteLeg = { distance_m: number; duration_s: number };
export type RouteTable = Map<string, RouteLeg>;

export const routeKey = (mode: RouteMode, from: string, to: string) => `${mode}|${from}|${to}`;

/** 读入某城市的路程矩阵（约 1000～2000 行）。 */
export async function loadRoutes(db: D1Database, cityId: string): Promise<RouteTable> {
	const { results } = await db
		.prepare(
			"SELECT mode, from_key, to_key, distance_m, duration_s FROM route_matrix WHERE city_id = ?",
		)
		.bind(cityId)
		.all();
	const table: RouteTable = new Map();
	for (const r of results) {
		const mode = prop(r, "mode");
		const distance = prop(r, "distance_m");
		const duration = prop(r, "duration_s");
		if (
			(mode === "drive" || mode === "walk") &&
			typeof distance === "number" &&
			typeof duration === "number"
		) {
			table.set(routeKey(mode, String(prop(r, "from_key")), String(prop(r, "to_key"))), {
				distance_m: distance,
				duration_s: duration,
			});
		}
	}
	return table;
}

// ---------------------------------------------------------------- md5（RFC 1321，高德签名用）

const SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const K = Array.from(
	{ length: 64 },
	(_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0,
);

export function md5Hex(text: string): string {
	const bytes = new TextEncoder().encode(text);
	const bitLength = bytes.length * 8;
	const padded = new Uint8Array((((bytes.length + 8) >> 6) + 1) * 64);
	padded.set(bytes);
	padded[bytes.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(padded.length - 8, bitLength >>> 0, true);
	view.setUint32(padded.length - 4, Math.floor(bitLength / 2 ** 32), true);
	let a0 = 0x67_45_23_01;
	let b0 = 0xef_cd_ab_89;
	let c0 = 0x98_ba_dc_fe;
	let d0 = 0x10_32_54_76;
	for (let offset = 0; offset < padded.length; offset += 64) {
		let [a, b, c, d] = [a0, b0, c0, d0];
		for (let i = 0; i < 64; i++) {
			const round = i >> 4;
			let f: number;
			let g: number;
			if (round === 0) {
				f = (b & c) | (~b & d);
				g = i;
			} else if (round === 1) {
				f = (d & b) | (~d & c);
				g = (5 * i + 1) % 16;
			} else if (round === 2) {
				f = b ^ c ^ d;
				g = (3 * i + 5) % 16;
			} else {
				f = c ^ (b | ~d);
				g = (7 * i) % 16;
			}
			const shift = SHIFTS[round * 4 + (i % 4)] ?? 0;
			const sum = (a + f + (K[i] ?? 0) + view.getUint32(offset + g * 4, true)) >>> 0;
			a = d;
			d = c;
			c = b;
			b = (b + ((sum << shift) | (sum >>> (32 - shift)))) >>> 0;
		}
		a0 = (a0 + a) >>> 0;
		b0 = (b0 + b) >>> 0;
		c0 = (c0 + c) >>> 0;
		d0 = (d0 + d) >>> 0;
	}
	const out = new DataView(new ArrayBuffer(16));
	[a0, b0, c0, d0].forEach((v, i) => {
		out.setUint32(i * 4, v, true);
	});
	return Array.from(new Uint8Array(out.buffer), (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}
