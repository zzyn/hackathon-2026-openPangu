/**
 * 与 Python 版逐项比对：fixtures/python-parity.json 由 scripts/gen_parity_fixtures.py 用 Python 版生成。
 * 覆盖模拟航班 / 酒店数据（含随机数与舍入）、需求解析、参考方案与离线方案文字。
 */
import { describe, expect, it } from "vite-plus/test";
import { planOffline } from "../src/agent.ts";
import { recommend } from "../src/tools.ts";
import { searchFlight, searchHotel } from "../src/travel-data.ts";
import { parseTripRequest } from "../src/trip-parser.ts";
import { parseIsoDate } from "../src/util.ts";
import fixtures from "./fixtures/python-parity.json";

const day = (iso: string) => {
	const t = parseIsoDate(iso);
	if (t === undefined) {
		throw new Error(`bad date ${iso}`);
	}
	return t;
};

describe("模拟数据与 Python 版一致", () => {
	it(`航班：${fixtures.flights.length} 组查询逐条一致`, () => {
		for (const { args, result } of fixtures.flights) {
			const [city, date, origin] = args;
			expect(searchFlight(city, date, origin), args.join(" ")).toEqual(result);
		}
	});

	it(`酒店：${fixtures.hotels.length} 组查询逐条一致`, () => {
		for (const { args, result } of fixtures.hotels) {
			const [city, date, nights] = args;
			expect(searchHotel(city, date, nights), args.join(" ")).toEqual(result);
		}
	});
});

describe("需求解析与 Python 版一致", () => {
	it(`${fixtures.parses.length} 条（4 个不同的“今天”）`, () => {
		for (const { text, today, result } of fixtures.parses) {
			expect(parseTripRequest(text, day(today)), `${today} ${text}`).toEqual(result);
		}
	});
});

describe("离线编排与 Python 版一致", () => {
	for (const c of fixtures.offline) {
		it(c.text, async () => {
			const trip = parseTripRequest(c.text, day(c.today));
			expect(recommend(trip)).toEqual(c.recommend);

			const events = [];
			for await (const event of planOffline(c.text, day(c.today))) {
				events.push(event);
			}
			const final = events.at(-1);
			expect(final?.type).toBe("final");
			if (final?.type !== "final") {
				return;
			}
			expect(final.answer).toBe(c.answer);
			expect(final.plan).toEqual(c.plan);
			expect(final.trip).toEqual(c.trip);
			expect(final.toolCalls).toEqual(c.toolCalls);
		});
	}
});
