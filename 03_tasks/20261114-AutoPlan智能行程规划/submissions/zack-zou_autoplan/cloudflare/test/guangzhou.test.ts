/** 广州升级为目的地（迁移 0005）：城市数据、景点、闭馆日、当地特色餐厅与数据库回查。使用本地 D1。 */
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { env } from "cloudflare:workers";
import { planOffline } from "../src/agent.ts";
import type { PlanEvent } from "../src/agent.ts";
import { Repo, loadDataset } from "../src/repo.ts";
import { parseIsoDate } from "../src/util.ts";
import { applyMigrations } from "./setup-db.ts";

const TODAY = parseIsoDate("2026-11-14") ?? 0; // 周六；「下周二」为 2026-11-17

async function plan(text: string) {
	const repo = new Repo(await loadDataset(env.DB));
	const events: Array<PlanEvent> = [];
	for await (const e of planOffline(text, { repo, today: TODAY })) {
		events.push(e);
	}
	const final = events.at(-1);
	if (final?.type !== "final" || !final.plan) {
		throw new Error("没有行程");
	}
	return final;
}

describe("广州为目的地", () => {
	beforeAll(applyMigrations);

	it("城市数据：不再只是出发地，出租车与地铁使用官方规则", async () => {
		const repo = new Repo(await loadDataset(env.DB));
		const gz = repo.city("广州");
		expect(gz?.origin_only).toBe(0);
		expect(gz?.taxi_source).toBe("src_gz_taxi");
		expect(gz?.metro_tiers.slice(0, 5)).toEqual([
			[4, 2],
			[8, 3],
			[12, 4],
			[18, 5],
			[24, 6],
		]);
		expect(gz?.metro_tiers.at(-1)).toEqual([136, 20]); // 封顶 20 元
		expect(gz?.local_cuisines).toEqual(["粤菜", "早茶"]);
	});

	it("13 个景点，每行都指向来源；石室圣心大教堂暂不上线", async () => {
		const repo = new Repo(await loadDataset(env.DB));
		const pois = repo.pois("guangzhou");
		expect(pois).toHaveLength(13);
		expect(pois.map((p) => p.id)).not.toContain("gz_cathedral");
		const known = new Set(repo.sources().map((s) => s.id));
		for (const p of pois) {
			expect(known.has(p.hours_source) && known.has(p.ticket_source)).toBe(true);
		}
		expect(repo.restaurants("guangzhou")).toHaveLength(14);
		expect(repo.hotels("guangzhou")).toHaveLength(3);
	});

	it("周二陈家祠闭馆：从行程中排除并说明原因；当地特色午餐排到粤菜 / 早茶；回查通过", async () => {
		const final = await plan("下周二在广州玩一天，想吃早茶，看看陈家祠和广州塔");
		const p = final.plan;
		if (!p) {
			throw new Error("没有行程");
		}
		expect(p.city.name).toBe("广州");
		expect(p.days[0]?.date).toBe("2026-11-17");
		const stops = p.days.flatMap((d) => d.items).filter((x) => x.type === "stop");
		expect(stops.map((s) => s.poi_id)).not.toContain("gz_chenclan");
		expect(stops.map((s) => s.poi_id)).toContain("gz_cantontower");
		expect(p.excluded.find((e) => e.id === "gz_chenclan")?.reasons.join("")).toContain("周二闭馆");
		const lunch = p.days
			.flatMap((d) => d.items)
			.find((x) => x.type === "meal" && x.label === "午餐");
		expect(lunch?.type === "meal" ? lunch.local : false).toBe(true);
		// 高德取到的真实人均不标「样例」
		expect(lunch?.type === "meal" ? lunch.formula : "").toContain("（高德参考）");
		expect(final.audit.plan_checks?.ok).toBe(true);
		expect(p.sources_used).toContain("src_gz_third_party");
	});

	it("周三陈家祠照常开放，可以排进行程", async () => {
		const final = await plan("下周三在广州玩一天，想看陈家祠");
		const stops = final.plan?.days.flatMap((d) => d.items).filter((x) => x.type === "stop") ?? [];
		expect(stops.map((s) => (s.type === "stop" ? s.poi_id : ""))).toContain("gz_chenclan");
		expect(final.audit.plan_checks?.ok).toBe(true);
	});
});
