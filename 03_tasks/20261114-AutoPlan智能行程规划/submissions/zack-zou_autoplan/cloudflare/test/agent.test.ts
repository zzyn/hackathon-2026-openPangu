/**
 * Agent 编排循环与接口层测试：用按剧本回复的假模型代替 Workers AI，不调用真实模型。
 * 接口测试使用本地模拟的 D1（执行与线上相同的迁移）与假的 Open-Meteo（替换全局 fetch，不发真实请求）。
 */
import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import {
	AgentError,
	RetryableError,
	parseTextToolCalls,
	planStream,
	validateInput,
} from "../src/agent.ts";
import type { ChatMessage, ModelCaller, ModelReply, PlanEvent } from "../src/agent.ts";
import { Repo } from "../src/repo.ts";
import type { Dataset } from "../src/repo.ts";
import { addDays, isoDate, parseIsoDate, prop, todayInChina } from "../src/util.ts";
import { fakeOpenMeteo } from "./fake-open-meteo.ts";
import fixtures from "./fixtures/python-parity.json";
import { applyMigrations } from "./setup-db.ts";

const dataset: Dataset = fixtures.rows;
const repo = new Repo(dataset);
const TODAY = parseIsoDate("2026-11-14") ?? 0;
const TEXT = "明天带爸妈在北京玩一天，我妈腿脚不好，需要无障碍厕所";

type Turn = ModelReply | Error;

/** 按顺序回放剧本的假模型；同时记录每次收到的消息。 */
function scripted(turns: Array<Turn>): { callModel: ModelCaller; seen: Array<Array<ChatMessage>> } {
	const seen: Array<Array<ChatMessage>> = [];
	let i = 0;
	const callModel: ModelCaller = async function* (messages) {
		seen.push([...messages]);
		const turn = turns[i++];
		yield { kind: "reasoning", delta: "思考中" };
		if (turn === undefined) {
			throw new Error("剧本已用完");
		}
		if (turn instanceof Error) {
			throw turn;
		}
		if (turn.content) {
			yield { kind: "content", delta: turn.content };
		}
		return turn;
	};
	return { callModel, seen };
}

const call = (name: string, args: object, id = name): ModelReply => ({
	content: "",
	toolCalls: [{ id, name, arguments: args }],
});
const say = (content: string): ModelReply => ({ content, toolCalls: [] });

async function collect(stream: AsyncGenerator<PlanEvent>): Promise<Array<PlanEvent>> {
	const events: Array<PlanEvent> = [];
	for await (const event of stream) {
		events.push(event);
	}
	return events;
}

const run = (turns: Array<Turn>, text = TEXT) => {
	const { callModel, seen } = scripted(turns);
	return {
		seen,
		events: collect(planStream(text, { repo, today: TODAY, callModel, thinking: true })),
	};
};

describe("planStream", () => {
	it("解析 → 查询 → 规划 → 讲解，讲解中的数字逐一核验", async () => {
		const { events } = run([
			call("parse_request", { text: TEXT }),
			call("get_weather", { city: "北京", date: "2026-11-15" }),
			call("plan_itinerary", {}),
			say(
				"### 行程亮点\n首站 09:30 出发。\n### 特殊需求说明\n无障碍厕所全部满足。\n### 出行提醒\n预计花费 99999 元。",
			),
		]);
		const list = await events;
		const final = list.at(-1);
		expect(final?.type).toBe("final");
		if (final?.type !== "final") {
			return;
		}
		expect(final.mode).toBe("agent");
		expect(final.toolCalls).toEqual(["parse_request", "get_weather", "plan_itinerary"]);
		expect(final.plan?.city.name).toBe("北京");
		expect(final.audit.plan_checks?.ok).toBe(true);
		// 99999 在数据库与工具返回中都找不到出处，应被标出
		expect(final.audit.unverified).toContain("99999");
		expect(list.filter((e) => e.type === "round")).toHaveLength(4);
		expect(list.some((e) => e.type === "content")).toBe(true);
	});

	it("模型跳过 plan_itinerary 时要求补调一次", async () => {
		const { events, seen } = run([
			call("parse_request", { text: TEXT }),
			say("直接给你推荐：故宫"),
			call("plan_itinerary", {}),
			say("### 行程亮点\n已按数据库安排。"),
		]);
		expect((await events).at(-1)?.type).toBe("final");
		const nudge = seen.at(2)?.at(-1);
		expect(nudge?.role).toBe("user");
		expect(nudge?.content).toContain("plan_itinerary");
	});

	it("找地点意图不需要生成行程", async () => {
		const text = "帮我找几个有停车场和AED的地方";
		const { events } = run(
			[
				call("parse_request", { text }),
				call("find_places", { aed: true, parking: true }),
				say("找到这些地方。"),
			],
			text,
		);
		const final = (await events).at(-1);
		expect(final?.type === "final" ? final.plan : "x").toBeNull();
	});

	it("plan_itinerary 最多 3 次，超出时返回错误让模型直接回答", async () => {
		const { events } = run([
			call("parse_request", { text: TEXT }),
			call("plan_itinerary", {}, "p1"),
			call("plan_itinerary", {}, "p2"),
			call("plan_itinerary", {}, "p3"),
			call("plan_itinerary", {}, "p4"),
			say("### 行程亮点\n以最后一次规划为准。"),
		]);
		const results = (await events).filter(
			(e) => e.type === "tool_result" && e.name === "plan_itinerary",
		);
		expect(
			results.map((e) => (e.type === "tool_result" ? prop(e.result, "plan_calls_left") : null)),
		).toEqual([2, 1, 0, undefined]);
		const last = results.at(-1);
		expect(last?.type === "tool_result" ? prop(last.result, "error") : "").toContain("已规划 3 次");
	});

	it("模型临时故障时重试", async () => {
		const { events } = run([
			new RetryableError("模型服务暂时不可用"),
			call("parse_request", { text: TEXT }),
			call("plan_itinerary", {}),
			say("### 行程亮点\nok"),
		]);
		const list = await events;
		expect(list.some((e) => e.type === "retry")).toBe(true);
		expect(list.at(-1)?.type).toBe("final");
	});

	it("工具参数错误回填给模型，而不是中断", async () => {
		const { events } = run([
			call("get_weather", { city: "火星", date: "2026-11-15" }),
			call("parse_request", { text: TEXT, extra: 1 }),
			call("parse_request", { text: TEXT }),
			call("plan_itinerary", {}),
			say("### 行程亮点\nok"),
		]);
		const errors = (await events).filter(
			(e) => e.type === "tool_result" && typeof prop(e.result, "error") === "string",
		);
		expect(errors).toHaveLength(2);
	});
});

describe("输入与正文解析", () => {
	it("拒绝空输入与超长输入", () => {
		expect(() => validateInput(" ")).toThrow(AgentError);
		expect(() => validateInput("字".repeat(201))).toThrow("200 字");
	});

	it("识别写在正文里的工具调用", () => {
		const calls = parseTextToolCalls(
			String.raw`<tool_call>{"name": "plan_itinerary", "arguments": "{\"must_visit\": [\"故宫\"]}"}</tool_call>`,
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.arguments).toEqual({ must_visit: ["故宫"] });
	});
});

const post = (path: string, body: object) =>
	exports.default.fetch(`https://example.com${path}`, {
		method: "POST",
		body: JSON.stringify(body),
	});

const REAL_TODAY = isoDate(todayInChina());

/** 从 SSE 响应中取出最后一个事件（final）。 */
// oxlint-disable-next-line quality/no-unknown-returns -- 测试辅助：结果交给 prop() 逐字段断言
async function finalEvent(resp: Response): Promise<unknown> {
	const frames = (await resp.text()).split("\n\n").filter((f) => f.startsWith("data: "));
	const final: unknown = JSON.parse((frames.at(-1) ?? "data: null").slice(6));
	return final;
}

describe("接口（本地 D1 + 假 Open-Meteo）", () => {
	beforeAll(async () => {
		await applyMigrations();
		vi.stubGlobal("fetch", fakeOpenMeteo(REAL_TODAY).fetcher);
	});
	afterAll(() => {
		vi.unstubAllGlobals();
	});

	it("GET /api/meta 返回城市、基准日期与模型名", async () => {
		const resp = await exports.default.fetch("https://example.com/api/meta");
		expect(resp.status).toBe(200);
		const meta: unknown = await resp.json();
		// 基准日期为真实的今天，天气范围为今天起 16 天的实时预报
		expect(prop(meta, "today")).toBe(REAL_TODAY);
		expect(prop(meta, "modelLabel")).toContain("GLM");
		expect(prop(meta, "weatherRange")).toEqual([REAL_TODAY, isoDate(addDays(todayInChina(), 15))]);
		const cities = prop(meta, "cities");
		expect(Array.isArray(cities) ? cities.length : 0).toBe(6);
	});

	it("POST /api/parse 返回规则解析结果", async () => {
		const resp = await post("/api/parse", { text: TEXT });
		const data: unknown = await resp.json();
		expect(prop(prop(data, "request"), "city")).toBe("beijing");
		expect(prop(prop(prop(data, "request"), "party"), "seniors")).toBe(2);
	});

	it("离线规划通过 SSE 推送，并写入 D1 规划历史", async () => {
		const resp = await post("/api/plan/stream", { text: TEXT, offline: true });
		expect(resp.headers.get("Content-Type")).toContain("text/event-stream");
		const frames = (await resp.text()).split("\n\n").filter((f) => f.startsWith("data: "));
		const final: unknown = JSON.parse((frames.at(-1) ?? "data: null").slice(6));
		expect(prop(final, "type")).toBe("final");
		const planId = prop(final, "planId");
		expect(typeof planId).toBe("number");

		const list: unknown = await (
			await exports.default.fetch("https://example.com/api/plans")
		).json();
		const plans = prop(list, "plans");
		expect(Array.isArray(plans) && plans.some((p) => prop(p, "id") === planId)).toBe(true);

		const detail: unknown = await (
			await exports.default.fetch(`https://example.com/api/plans/${String(planId)}`)
		).json();
		expect(prop(prop(detail, "plan"), "title")).toContain("北京");
		expect(prop(prop(detail, "audit"), "ok")).toBe(true);
	});

	it("「明天」按真实日期规划，并使用 Open-Meteo 实时天气（回查通过）", async () => {
		const final = await finalEvent(await post("/api/plan/stream", { text: TEXT, offline: true }));
		const days = prop(prop(final, "plan"), "days");
		const first: unknown = Array.isArray(days) ? days[0] : undefined;
		expect(prop(first, "date")).toBe(isoDate(addDays(todayInChina(), 1)));
		expect(prop(prop(first, "weather"), "source")).toBe("src_open_meteo");
		expect(prop(prop(first, "weather"), "condition")).toBe("晴");
		expect(prop(prop(prop(final, "audit"), "plan_checks"), "ok")).toBe(true);
		const used = prop(prop(final, "plan"), "sources_used");
		expect(Array.isArray(used) && used.includes("src_open_meteo")).toBe(true);
	});

	it("请求固定 today=2026-11-14 时使用数据库中的天气样例（与 Python 版一致，便于复现评测）", async () => {
		const final = await finalEvent(
			await post("/api/plan/stream", { text: TEXT, offline: true, today: "2026-11-14" }),
		);
		const days = prop(prop(final, "plan"), "days");
		const first: unknown = Array.isArray(days) ? days[0] : undefined;
		expect(prop(first, "date")).toBe("2026-11-15");
		expect(prop(prop(first, "weather"), "source")).toBe("src_sample_weather");
		// 样例天气不带抓取时间字段，结构与 Python 版一致
		expect(prop(first, "weather")).not.toHaveProperty("fetched_at");
	});

	it("GET /api/db/stats 与 /api/db/table 可浏览数据库", async () => {
		const stats: unknown = await (
			await exports.default.fetch("https://example.com/api/db/stats")
		).json();
		expect(prop(prop(stats, "stats"), "pois")).toBe(59); // 46 + 广州 13
		expect(prop(prop(stats, "stats"), "sources")).toBe(66); // 51 条种子来源 + 实时天气 + 高德（距离、行政区划）+ 城际估算规则 + 广州 10 条 + OSM
		const table: unknown = await (
			await exports.default.fetch("https://example.com/api/db/table/sources?limit=5")
		).json();
		const rows = prop(table, "rows");
		expect(Array.isArray(rows) ? rows.length : 0).toBe(5);
		const bad = await exports.default.fetch("https://example.com/api/db/table/secrets");
		expect(bad.status).toBe(400);
	});

	it("空需求返回 400，未知接口返回 404", async () => {
		expect((await post("/api/parse", { text: "" })).status).toBe(400);
		expect((await exports.default.fetch("https://example.com/api/unknown")).status).toBe(404);
	});

	it("规划接口每个 IP 每分钟最多 3 次（前面的用例已用满），超出返回 429", async () => {
		const resp = await post("/api/plan/stream", { text: TEXT, offline: true });
		expect(resp.status).toBe(429);
		expect(await resp.json()).toEqual({ error: "请求过于频繁，请稍后再试" });
	});
});
