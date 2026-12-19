/** 高德路径规划测试：签名、坐标转换、分批刷新矩阵（假接口 + 本地 D1）、规划时使用真实路程与回退。 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { planOffline } from "../src/agent.ts";
import type { PlanEvent } from "../src/agent.ts";
import {
	MAX_CALLS_PER_RUN,
	amapSignature,
	loadRoutes,
	md5Hex,
	refreshRoutes,
	routeCities,
	routeKey,
	routePlaces,
	wgs84ToGcj02,
} from "../src/amap.ts";
import { Place, Planner } from "../src/planner.ts";
import { Repo, loadDataset } from "../src/repo.ts";
import type { Dataset } from "../src/repo.ts";
import { parseRequest } from "../src/request-parser.ts";
import { parseIsoDate, prop } from "../src/util.ts";
import fixtures from "./fixtures/python-parity.json";
import { applyMigrations } from "./setup-db.ts";

const dataset: Dataset = fixtures.rows;
const TODAY = parseIsoDate("2026-11-14") ?? 0;
const CRED = { key: "testkey", secret: "testsecret" };

/** 假的高德距离测量：每个起点返回固定的路程（驾车 8 km / 15 分钟，步行 1.5 km / 20 分钟），并记录请求。 */
function fakeAmap(): { fetcher: (url: string) => Promise<Response>; urls: Array<string> } {
	const urls: Array<string> = [];
	const fetcher = async (url: string): Promise<Response> => {
		urls.push(url);
		const q = new URL(url).searchParams;
		const walk = q.get("type") === "3";
		const origins = (q.get("origins") ?? "").split("|");
		return Response.json({
			status: "1",
			info: "OK",
			infocode: "10000",
			results: origins.map((_, i) => ({
				origin_id: String(i + 1),
				dest_id: "1",
				distance: walk ? "1500" : "8000",
				duration: walk ? "1200" : "900",
			})),
		});
	};
	return { fetcher, urls };
}

async function collect(stream: AsyncGenerator<PlanEvent>): Promise<Array<PlanEvent>> {
	const events: Array<PlanEvent> = [];
	for await (const e of stream) {
		events.push(e);
	}
	return events;
}

describe("签名与坐标", () => {
	it("md5 与标准值一致（含中文）", () => {
		expect(md5Hex("")).toBe("d41d8cd98f00b204e9800998ecf8427e");
		expect(md5Hex("abc")).toBe("900150983cd24fb0d6963f7d28e17f72");
		expect(md5Hex("高德|北京")).toBe("0afb3d7128c3b6c49a23d8c769b96f67");
	});

	it("数字签名：参数按名称升序拼接后接私钥取 MD5（标准值由 Python 计算）", () => {
		const params = {
			key: "testkey",
			origins: "116.1,39.1|116.2,39.2",
			destination: "116.4,39.9",
			type: "1",
			output: "json",
		};
		expect(amapSignature(params, "testsecret")).toBe("725f18b7b762b5618fc9bf9dda68c8e7");
	});

	it("WGS-84 → GCJ-02：北京约向东北偏移数百米", () => {
		const [lat, lng] = wgs84ToGcj02(39.9163, 116.3972);
		expect(lat - 39.9163).toBeGreaterThan(0.0005);
		expect(lat - 39.9163).toBeLessThan(0.003);
		expect(lng - 116.3972).toBeGreaterThan(0.004);
		expect(lng - 116.3972).toBeLessThan(0.008);
	});
});

describe("地点清单", () => {
	it("只为国内目的地城市建矩阵，地点含景点、餐厅、酒店、车站与市中心", () => {
		expect(routeCities(dataset)).toEqual(["beijing", "hangzhou", "shanghai"]);
		expect(routePlaces(dataset, "beijing")).toHaveLength(30);
		expect(routePlaces(dataset, "hangzhou")).toHaveLength(26);
		expect(routePlaces(dataset, "shanghai")).toHaveLength(20);
		expect(routePlaces(dataset, "beijing").at(-1)?.key).toBe("center:beijing");
	});
});

/** 模拟 Key 无效时高德的返回。 */
const invalid = async () =>
	Response.json({ status: "0", info: "INVALID_USER_KEY", infocode: "10001" });

describe("分批刷新路程矩阵（假接口 + 本地 D1）", () => {
	beforeAll(applyMigrations);

	it("每次最多 40 次调用，请求带签名与 GCJ-02 坐标，多次运行后矩阵完整", async () => {
		const data = await loadDataset(env.DB);
		const fake = fakeAmap();
		const first = await refreshRoutes(
			env.DB,
			data,
			CRED,
			fake.fetcher,
			Date.now(),
			MAX_CALLS_PER_RUN,
			0,
		);
		// 每个国内目的地城市的全部地点 × 驾车 / 步行（广州的地点数随数据更新变化，按实际计算）
		const places = routeCities(data).reduce((n, c) => n + routePlaces(data, c).length, 0);
		expect(first.pending).toBe(places * 2);
		expect(first.done).toBe(MAX_CALLS_PER_RUN);
		expect(fake.urls).toHaveLength(MAX_CALLS_PER_RUN);
		const q = new URL(fake.urls[0] ?? "").searchParams;
		expect(q.get("key")).toBe("testkey");
		expect(q.get("sig")).toMatch(/^[0-9a-f]{32}$/);
		// 签名只覆盖除 sig 外的参数
		const params = Object.fromEntries([...q.entries()].filter(([k]) => k !== "sig"));
		expect(q.get("sig")).toBe(amapSignature(params, "testsecret"));

		// 继续运行直到全部完成，之后不再调用接口
		let report = first;
		for (let i = 0; i < 5 && report.pending > report.done; i++) {
			report = await refreshRoutes(
				env.DB,
				data,
				CRED,
				fake.fetcher,
				Date.now(),
				MAX_CALLS_PER_RUN,
				0,
			);
		}
		const idle = await refreshRoutes(
			env.DB,
			data,
			CRED,
			fake.fetcher,
			Date.now(),
			MAX_CALLS_PER_RUN,
			0,
		);
		expect(idle.pending).toBe(0);
		const beijing = await loadRoutes(env.DB, "beijing");
		expect(beijing.size).toBe(30 * 29 * 2);
		expect(beijing.get(routeKey("drive", "bj_gugong", "bj_tiantan"))).toEqual({
			distance_m: 8000,
			duration_s: 900,
		});
	});

	it("Key 无效时记录错误并停止本次刷新", async () => {
		const data = await loadDataset(env.DB);
		await env.DB.prepare("DELETE FROM route_jobs WHERE city_id = 'shanghai'").run();
		const report = await refreshRoutes(
			env.DB,
			data,
			CRED,
			invalid,
			Date.now(),
			MAX_CALLS_PER_RUN,
			0,
		);
		expect(report.failed).toBe(1);
		expect(report.stopped).toContain("INVALID_USER_KEY");
		const job = await env.DB.prepare(
			"SELECT last_error FROM route_jobs WHERE last_error IS NOT NULL LIMIT 1",
		).first();
		expect(String(prop(job, "last_error"))).toContain("INVALID_USER_KEY");
	});
});

describe("规划时使用真实路程", () => {
	beforeAll(applyMigrations);

	it("挂上矩阵后，打车按高德驾车路程计时计费，并登记来源", () => {
		const repo = new Repo(dataset);
		repo.attachRoutes(
			"beijing",
			new Map([
				[routeKey("drive", "bj_gugong", "bj_tiantan"), { distance_m: 8000, duration_s: 900 }],
			]),
		);
		const req = parseRequest("明天北京打车玩一天", TODAY, repo);
		const planner = new Planner(repo, req);
		const gugong = new Place("故宫博物院", 39.9163, 116.3972, "poi", "bj_gugong");
		const tiantan = new Place("天坛公园", 39.8822, 116.4066, "poi", "bj_tiantan");
		const leg = planner.leg(gugong, tiantan, 600);
		expect(leg.mode).toBe("taxi");
		expect(leg.distance_m).toBe(8000);
		expect(leg.minutes).toBe(15 + 6); // 高德 15 分钟 + 等车 6 分钟
		expect(leg.formula).toContain("高德驾车路程 8.0 km：起步");
		expect(planner.sources.has("src_amap_route")).toBe(true);

		// 矩阵里没有的方向（天坛 → 故宫）回退到估算
		const back = planner.leg(tiantan, gugong, 600);
		expect(back.formula).not.toContain("高德");
	});

	it("离线规划：规划前按城市加载矩阵，行程中的路程来自高德；不加载时与原来一致", async () => {
		const repo = new Repo(await loadDataset(env.DB));
		const text = "明天带爸妈在北京玩一天，我妈腿脚不好，需要无障碍厕所";
		const withRoutes = await collect(
			planOffline(text, {
				repo,
				today: TODAY,
				prepareCity: async (cityId) => {
					repo.attachRoutes(cityId, await loadRoutes(env.DB, cityId));
				},
			}),
		);
		const final = withRoutes.at(-1);
		if (final?.type !== "final" || !final.plan) {
			throw new Error("没有行程");
		}
		const legs = final.plan.days.flatMap((d) => d.items).filter((x) => x.type === "travel");
		expect(legs.some((x) => x.formula.includes("高德"))).toBe(true);
		expect(final.plan.sources_used).toContain("src_amap_route");
		expect(final.audit.plan_checks?.ok).toBe(true);

		const plain = await collect(
			planOffline(text, { repo: new Repo(await loadDataset(env.DB)), today: TODAY }),
		);
		const plainFinal = plain.at(-1);
		expect(plainFinal?.type === "final" ? plainFinal.plan?.sources_used : []).not.toContain(
			"src_amap_route",
		);
	});
});
