/** OSM 设施测试：Overpass 解析、每月刷新（假接口 + 本地 D1）、最近设施、规划时附上周边设施。 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { planOffline } from "../src/agent.ts";
import type { PlanEvent } from "../src/agent.ts";
import {
	distanceM,
	nearestFacilities,
	osmPoints,
	overpassQuery,
	parseOverpass,
	refreshOsm,
} from "../src/osm.ts";
import type { OsmFacility } from "../src/osm.ts";
import { Repo, loadDataset } from "../src/repo.ts";
import { parseIsoDate } from "../src/util.ts";
import { applyMigrations } from "./setup-db.ts";

const TODAY = parseIsoDate("2026-11-14") ?? 0;
const NOW = Date.parse("2026-12-20T00:00:00Z");
const DAY_MS = 86_400_000;

/** 假 Overpass：主实例返回 504，备用实例在每个查询点以北约 111 m 放一台 AED，第一个点再放一个无障碍厕所。 */
function fakeOverpass(): { fetcher: typeof fetch; calls: Array<string> } {
	const calls: Array<string> = [];
	const fetcher: typeof fetch = async (input, init) => {
		const url = String(input);
		calls.push(new URL(url).host);
		if (!url.includes("osm.jp")) {
			return new Response("busy", { status: 504, headers: { "Content-Type": "text/html" } });
		}
		const query = new URLSearchParams(String(init?.body)).get("data") ?? "";
		const points = [...query.matchAll(/around:\d+,([\d.]+),([\d.]+)\)\[emergency/g)].map((m) => ({
			lat: Number(m[1]),
			lng: Number(m[2]),
		}));
		const elements: Array<Record<string, unknown>> = points.map((p, i) => ({
			type: "node",
			id: 1000 + i,
			lat: p.lat + 0.001,
			lon: p.lng,
			tags: { emergency: "defibrillator", "defibrillator:location": `入口 ${i}` },
		}));
		const first = points[0];
		if (first) {
			elements.push({
				type: "way",
				id: 1,
				center: { lat: first.lat, lon: first.lng + 0.0005 },
				tags: { amenity: "toilets", wheelchair: "yes", name: "公共厕所" },
			});
		}
		return Response.json({ elements });
	};
	return { fetcher, calls };
}

async function collect(gen: AsyncGenerator<PlanEvent>): Promise<Array<PlanEvent>> {
	const out: Array<PlanEvent> = [];
	for await (const e of gen) {
		out.push(e);
	}
	return out;
}

describe("OSM 设施", () => {
	beforeAll(applyMigrations);

	it("解析 Overpass：节点与路径中心点；同时是 AED 和无障碍厕所时各记一条；缺坐标的跳过", () => {
		const rows = parseOverpass(
			{
				elements: [
					{
						type: "node",
						id: 1,
						lat: 35.7,
						lon: 139.8,
						tags: { emergency: "defibrillator", name: "浅草文化观光中心" },
					},
					{
						type: "way",
						id: 2,
						center: { lat: 35.71, lon: 139.81 },
						tags: { "toilets:wheelchair": "yes" },
					},
					{
						type: "node",
						id: 3,
						lat: 35.72,
						lon: 139.82,
						tags: { amenity: "toilets", wheelchair: "limited", emergency: "defibrillator" },
					},
					{
						type: "node",
						id: 4,
						lat: 35.73,
						lon: 139.83,
						tags: { amenity: "toilets", wheelchair: "no" },
					},
					{ type: "way", id: 5, tags: { emergency: "defibrillator" } },
				],
			},
			"tokyo",
			"t",
		);
		expect(rows.map((r) => [r.id, r.kind, r.name])).toEqual([
			["aed:node/1", "aed", "浅草文化观光中心"],
			["accessible_toilet:way/2", "accessible_toilet", ""],
			["aed:node/3", "aed", ""],
			["accessible_toilet:node/3", "accessible_toilet", ""],
		]);
		expect(() => parseOverpass({ remark: "timeout" }, "tokyo", "t")).toThrow("格式错误");
	});

	it("查询覆盖东京全部景点与餐厅，每个点查 AED 和两种无障碍厕所标注", async () => {
		const data = await loadDataset(env.DB);
		const points = osmPoints(data, "tokyo");
		expect(points.length).toBe(
			[...data.pois, ...data.restaurants].filter((p) => p.city_id === "tokyo").length,
		);
		const q = overpassQuery(points.slice(0, 1));
		expect(q).toContain("around:500,");
		expect(q).toContain("[emergency=defibrillator]");
		expect(q).toContain('["toilets:wheelchair"~');
		expect(q).toMatch(/out center tags;$/);
	});

	it("最近设施：只取半径内最近的一个；都没有时返回 undefined", () => {
		const at = { lat: 35.7, lng: 139.8 };
		const f = (id: string, kind: OsmFacility["kind"], dLat: number): OsmFacility => ({
			id,
			city_id: "tokyo",
			kind,
			name: id,
			lat: at.lat + dLat,
			lng: at.lng,
			source: "src_osm",
			fetched_at: "t",
		});
		const nearby = nearestFacilities(
			[f("far", "aed", 0.003), f("near", "aed", 0.001), f("out", "accessible_toilet", 0.01)],
			at,
		);
		expect(nearby?.aed?.name).toBe("near");
		expect(nearby?.aed?.distance_m).toBe(Math.round(distanceM(at, { lat: 35.701, lng: 139.8 })));
		expect(nearby?.accessible_toilet).toBeUndefined();
		expect(nearestFacilities([f("out", "aed", 0.01)], at)).toBeUndefined();
	});

	it("每月刷新：主实例失败时换备用实例；一个月内不重复抓取；过期后重抓并删掉旧条目", async () => {
		const data = await loadDataset(env.DB);
		const fake = fakeOverpass();
		const report = await refreshOsm(env.DB, data, fake.fetcher, NOW);
		const expected = osmPoints(data, "tokyo").length + 1;
		expect(report).toEqual({ tokyo: expected });
		expect(fake.calls).toEqual(["overpass.kumi.systems", "maps.mail.ru", "overpass.osm.jp"]);

		expect(await refreshOsm(env.DB, data, fake.fetcher, NOW + 10 * DAY_MS)).toEqual({});

		await env.DB.prepare(
			"INSERT INTO osm_facilities VALUES ('aed:node/9', 'tokyo', 'aed', '已删除', 35.7, 139.8, 'src_osm', '2026-01-01T00:00:00.000Z')",
		).run();
		expect(await refreshOsm(env.DB, data, fake.fetcher, NOW + 31 * DAY_MS)).toEqual({
			tokyo: expected,
		});
		const count = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM osm_facilities WHERE id = 'aed:node/9'",
		).first("n");
		expect(count).toBe(0);
	});

	it("规划：每一站附上周边设施，AED 需求注明 OSM 距离，来源列出 OSM；复现评测时不附", async () => {
		const data = await loadDataset(env.DB);
		expect(data.osm_facilities?.length).toBeGreaterThan(0);
		const text = "下周三带爸妈在东京玩一天，需要 AED";

		const final = (
			await collect(planOffline(text, { repo: new Repo(data, { osm: true }), today: TODAY }))
		).at(-1);
		if (final?.type !== "final" || !final.plan) {
			throw new Error("没有行程");
		}
		const stops = final.plan.days.flatMap((d) => d.items).filter((x) => x.type === "stop");
		expect(stops.length).toBeGreaterThan(0);
		for (const s of stops) {
			if (s.type !== "stop") {
				continue;
			}
			// 每个点以北约 111 m 有一台 AED；附近餐厅的 AED 可能更近
			expect(s.nearby?.aed?.distance_m).toBeLessThanOrEqual(111);
			const flag = s.need_flags.find((f) => f.need === "aed");
			expect(flag?.detail).toMatch(/^OSM：约 \d+ m 处有AED 急救设备（入口 \d+）$/);
		}
		expect(final.plan.sources_used).toContain("src_osm");
		expect(final.audit.plan_checks?.ok).toBe(true);

		const plain = (await collect(planOffline(text, { repo: new Repo(data), today: TODAY }))).at(-1);
		if (plain?.type !== "final" || !plain.plan) {
			throw new Error("没有行程");
		}
		expect(JSON.stringify(plain.plan)).not.toContain("nearby");
		expect(plain.plan.sources_used).not.toContain("src_osm");
	});
});
