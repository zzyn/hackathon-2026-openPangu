/** 实时天气（Open-Meteo）测试：换算规则、宁缺勿编、缓存与失败回退。使用本地 D1 与假的 Open-Meteo。 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { loadDataset } from "../src/repo.ts";
import { addDays, isoDate, todayInChina } from "../src/util.ts";
import {
	WEATHER_SOURCE,
	beaufort,
	refreshWeather,
	toWeatherRows,
	weatherCondition,
} from "../src/weather.ts";
import { fakeOpenMeteo } from "./fake-open-meteo.ts";
import { applyMigrations } from "./setup-db.ts";

describe("换算规则", () => {
	it("WMO 天气代码换算为中文，雨天都带「雨」字（规划器据此判断雨天）", () => {
		expect(weatherCondition(0)).toBe("晴");
		expect(weatherCondition(3)).toBe("阴");
		for (const code of [51, 61, 63, 65, 66, 80, 81, 82, 95]) {
			expect(weatherCondition(code)).toContain("雨");
		}
		expect(weatherCondition(71)).not.toContain("雨");
		expect(weatherCondition(42)).toBe("天气代码 42");
	});

	it("最大风速按蒲福风级换算", () => {
		expect(beaufort(0)).toBe(0);
		expect(beaufort(11.5)).toBe(3);
		expect(beaufort(30)).toBe(5);
		expect(beaufort(200)).toBe(12);
	});

	it("字段缺失的日期不写入，其余按整数入库并带来源与抓取时间", () => {
		const rows = toWeatherRows(
			"beijing",
			{
				daily: {
					time: ["2026-12-19", "2026-12-20"],
					weather_code: [61, null],
					temperature_2m_max: [0.4, 1],
					temperature_2m_min: [-7.6, -5],
					precipitation_probability_max: [80, 5],
					wind_speed_10m_max: [11.5, 9],
				},
			},
			"2026-12-19T10:00:00.000Z",
		);
		expect(rows).toEqual([
			{
				city_id: "beijing",
				date: "2026-12-19",
				condition: "小雨",
				temp_min: -8,
				temp_max: 0,
				precip_prob: 80,
				wind_level: 3,
				source: WEATHER_SOURCE,
				fetched_at: "2026-12-19T10:00:00.000Z",
			},
		]);
	});
});

/** 模拟 Open-Meteo 故障。 */
const failing = async () => new Response("down", { status: 503 });

describe("缓存到 D1", () => {
	beforeAll(applyMigrations);
	const today = isoDate(todayInChina());

	it("写入全部目的地城市 × 16 天，3 小时内不重复抓取", async () => {
		const fake = fakeOpenMeteo(today);
		const now = Date.now();
		const data = await refreshWeather(env.DB, await loadDataset(env.DB), today, fake.fetcher, now);
		expect(fake.calls()).toBe(1);
		const live = data.weather.filter((w) => w.source === WEATHER_SOURCE);
		expect(live).toHaveLength(5 * 16); // 北京、杭州、上海、东京、广州
		expect(live.find((w) => w.city_id === "beijing" && w.date === today)?.condition).toBe("小雨");

		// 写入的数据能从 D1 读回
		const reloaded = await loadDataset(env.DB);
		expect(reloaded.weather.filter((w) => w.source === WEATHER_SOURCE)).toHaveLength(5 * 16);

		// 3 小时内再次请求：不抓取
		await refreshWeather(env.DB, reloaded, today, fake.fetcher, now + 3_600_000);
		expect(fake.calls()).toBe(1);
		// 超过 3 小时：重新抓取
		await refreshWeather(env.DB, reloaded, today, fake.fetcher, now + 4 * 3_600_000);
		expect(fake.calls()).toBe(2);
	});

	it("Open-Meteo 不可用时沿用已有数据，不影响规划", async () => {
		const data = await loadDataset(env.DB);
		const later = Date.now() + 10 * 3_600_000; // 让缓存过期，迫使它尝试抓取
		const result = await refreshWeather(env.DB, data, today, failing, later);
		expect(result).toBe(data);
	});

	it("来源表登记了 Open-Meteo（新增的 api 类型），外键仍然有效", async () => {
		const source = await env.DB.prepare("SELECT kind, url FROM sources WHERE id = ?")
			.bind(WEATHER_SOURCE)
			.first();
		expect(source).toEqual({ kind: "api", url: "https://open-meteo.com/" });
		const orphans = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM weather w LEFT JOIN sources s ON s.id = w.source WHERE s.id IS NULL",
		).first();
		expect(orphans).toEqual({ n: 0 });
		expect(isoDate(addDays(todayInChina(), 15)) > today).toBe(true);
	});
});
