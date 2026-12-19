/** 出发地扩充测试：行政区划解析、每月刷新（假接口 + 本地 D1）、出发地识别、估算城际班次与接口。 */
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { planOffline } from "../src/agent.ts";
import type { PlanEvent } from "../src/agent.ts";
import { amapSignature, wgs84ToGcj02 } from "../src/amap.ts";
import { gcj02ToWgs84, parseDistricts, refreshOrigins } from "../src/origins.ts";
import { Repo, loadDataset } from "../src/repo.ts";
import { parseRequest } from "../src/request-parser.ts";
import { isoDate, parseIsoDate, prop, todayInChina } from "../src/util.ts";
import { fakeOpenMeteo } from "./fake-open-meteo.ts";
import { applyMigrations } from "./setup-db.ts";

const TODAY = parseIsoDate("2026-11-14") ?? 0;
const CRED = { key: "testkey", secret: "testsecret" };
const FETCHED = "2026-12-19T00:00:00.000Z";

/** 精简的「行政区域查询」返回：省 → 地级市；直辖市下面是区，特别行政区没有下级。 */
const DISTRICTS = {
	status: "1",
	info: "OK",
	infocode: "10000",
	districts: [
		{
			name: "中华人民共和国",
			level: "country",
			districts: [
				{
					name: "湖北省",
					level: "province",
					adcode: "420000",
					center: "114.341861,30.546498",
					districts: [
						{
							name: "武汉市",
							level: "city",
							adcode: "420100",
							center: "114.305215,30.592935",
							districts: [],
						},
						{
							name: "恩施土家族苗族自治州",
							level: "city",
							adcode: "422800",
							center: "109.488172,30.272156",
							districts: [],
						},
					],
				},
				{
					name: "北京市",
					level: "province",
					adcode: "110000",
					center: "116.407387,39.904179",
					// 与高德实际返回一致：直辖市下面还有一层市级的「北京城区」
					districts: [
						{
							name: "北京城区",
							level: "city",
							adcode: "110100",
							center: "116.405285,39.904989",
							districts: [],
						},
					],
				},
				{
					name: "香港特别行政区",
					level: "province",
					adcode: "810000",
					center: "114.171203,22.277468",
					districts: [],
				},
			],
		},
	],
};

async function collect(stream: AsyncGenerator<PlanEvent>): Promise<Array<PlanEvent>> {
	const events: Array<PlanEvent> = [];
	for await (const e of stream) {
		events.push(e);
	}
	return events;
}

describe("行政区划解析", () => {
	it("省下的地级市逐个计入；直辖市与特别行政区按整体计为一个城市", () => {
		const origins = parseDistricts(DISTRICTS, FETCHED);
		expect(origins.map((o) => [o.id, o.name, o.province])).toEqual([
			["cn:420100", "武汉", "湖北省"],
			["cn:422800", "恩施土家族苗族自治州", "湖北省"],
			["cn:110000", "北京", "北京市"],
			["cn:810000", "香港", "香港特别行政区"],
		]);
		expect(origins[0]?.source).toBe("src_amap_district");
	});

	it("GCJ-02 → WGS-84 与正向换算互逆（误差约 1 米）", () => {
		const [lat, lng] = gcj02ToWgs84(30.592935, 114.305215);
		const [backLat, backLng] = wgs84ToGcj02(lat, lng);
		expect(Math.abs(backLat - 30.592935)).toBeLessThan(0.00002);
		expect(Math.abs(backLng - 114.305215)).toBeLessThan(0.00002);
	});
});

describe("出发地扩充（本地 D1）", () => {
	const urls: Array<string> = [];
	const fetcher = async (url: string): Promise<Response> => {
		urls.push(url);
		return Response.json(DISTRICTS);
	};

	beforeAll(async () => {
		await applyMigrations();
		expect(await refreshOrigins(env.DB, CRED, fetcher)).toBe(4);
	});

	it("每月刷新一次，请求带数字签名", async () => {
		expect(await refreshOrigins(env.DB, CRED, fetcher)).toBe(0); // 30 天内不再请求
		expect(urls).toHaveLength(1);
		const q = new URL(urls[0] ?? "").searchParams;
		const params = Object.fromEntries([...q.entries()].filter(([k]) => k !== "sig"));
		expect(q.get("sig")).toBe(amapSignature(params, CRED.secret));
	});

	it("刷新时删除本次没有返回的旧条目（如旧版解析留下的「北京城区」）", async () => {
		await env.DB.prepare(
			"INSERT INTO origin_cities (id, adcode, name, full_name, province, lat, lng, source, fetched_at)" +
				" VALUES ('cn:110100', '110100', '北京城区', '北京城区', '北京市', 39.9, 116.4, 'src_amap_district', '2026-11-01T00:00:00.000Z')",
		).run();
		const later = Date.now() + 31 * 86_400_000; // 超过一个月，触发刷新
		expect(await refreshOrigins(env.DB, CRED, fetcher, later)).toBe(4);
		const stale = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM origin_cities WHERE id = 'cn:110100'",
		).first();
		expect(stale).toEqual({ n: 0 });
		const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM origin_cities").first();
		expect(total).toEqual({ n: 4 });
	});

	it("全国城市可作为出发地；与数据库城市同名时以数据库为准；复现评测时不扩充", async () => {
		const data = await loadDataset(env.DB);
		const repo = new Repo(data, { extendOrigins: true });
		expect(repo.originCity("武汉")?.id).toBe("cn:420100");
		expect(repo.originCity("武汉市")?.id).toBe("cn:420100");
		expect(repo.originCity("北京")).toBeUndefined(); // 数据库已有北京
		expect(repo.originCities().map((o) => o.name)).not.toContain("北京");

		const req = parseRequest("下周三从武汉去杭州玩两天，2个人", TODAY, repo);
		expect([req.origin, req.origin_name, req.city]).toEqual(["cn:420100", "武汉", "hangzhou"]);

		const plain = parseRequest("下周三从武汉去杭州玩两天，2个人", TODAY, new Repo(data));
		expect(plain.origin).toBeNull();
	});

	it("没有收录班次时按距离估算城际交通：标注估算、不编造票价、不计入费用，回查通过", async () => {
		const repo = new Repo(await loadDataset(env.DB), { extendOrigins: true });
		const events = await collect(
			planOffline("下周三从武汉去杭州玩两天，2个人", { repo, today: TODAY }),
		);
		const final = events.at(-1);
		if (final?.type !== "final" || !final.plan) {
			throw new Error("没有行程");
		}
		const go = final.plan.intercity?.go;
		expect(go?.source).toBe("src_estimate_intercity");
		expect(go?.mode).toBe("高铁（估算）");
		expect(go?.from).toBe("武汉站");
		expect(go?.formula).toContain("票价未收录");
		expect(final.plan.cost.lines.some((l) => l.category === "城际交通")).toBe(false);
		const note = final.plan.notes.find((n) => n.includes("已按约"));
		expect(note).toMatch(/的距离估算高铁约 \d+ 分钟/);
		expect(note).not.toContain("（估算）");
		expect(final.plan.title).toContain("武汉→杭州");
		expect(final.audit.plan_checks?.ok).toBe(true);

		const intercity = events.find((e) => e.type === "tool_result" && e.name === "get_intercity");
		expect(intercity?.type === "tool_result" ? prop(intercity.result, "estimated") : false).toBe(
			true,
		);
	});

	it("GET /api/meta 返回扩充的出发地（不含数据库已有城市）", async () => {
		// /api/meta 会先刷新天气：换上假的 Open-Meteo，不发真实请求
		vi.stubGlobal("fetch", fakeOpenMeteo(isoDate(todayInChina())).fetcher);
		let meta: unknown;
		try {
			meta = await (await exports.default.fetch("https://example.com/api/meta")).json();
		} finally {
			vi.unstubAllGlobals();
		}
		const origins = prop(meta, "originCities");
		expect(origins).toEqual([
			{ id: "cn:420100", name: "武汉", province: "湖北省" },
			{ id: "cn:422800", name: "恩施土家族苗族自治州", province: "湖北省" },
			{ id: "cn:810000", name: "香港", province: "香港特别行政区" },
		]);
	});
});
