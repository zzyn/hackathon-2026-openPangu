/**
 * Agent 编排循环与接口层测试：用按剧本回复的假模型代替 Workers AI，不调用真实模型。
 * 对应 Python 版 code/tests/test_agent.py 中的同类用例。
 */
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import {
	AgentError,
	RetryableError,
	parseTextToolCalls,
	planStream,
	validateInput,
} from "../src/agent.ts";
import type { ChatMessage, ModelCaller, ModelReply, PlanEvent } from "../src/agent.ts";
import { EVENT_DAY, TEST_CASES } from "../src/cases.ts";
import { parseIsoDate, prop } from "../src/util.ts";

const TODAY = parseIsoDate(EVENT_DAY) ?? 0;
const CASE1 = TEST_CASES[0]?.text ?? "";

type Turn = ModelReply | Error | ((messages: Array<ChatMessage>) => ModelReply);

/** 按顺序回放剧本的假模型；同时记录每次收到的消息。 */
function scripted(turns: Array<Turn>): { callModel: ModelCaller; seen: Array<Array<ChatMessage>> } {
	const seen: Array<Array<ChatMessage>> = [];
	let i = 0;
	const callModel: ModelCaller = async function* (messages) {
		seen.push([...messages]);
		const turn = turns[i++];
		yield "思考中";
		if (turn === undefined) {
			throw new Error("剧本已用完");
		}
		if (turn instanceof Error) {
			throw turn;
		}
		return typeof turn === "function" ? turn(messages) : turn;
	};
	return { callModel, seen };
}

const call = (name: string, args: object, id = name): ModelReply => ({
	content: "",
	toolCalls: [{ id, name, arguments: args }],
});

/** 按 tool_call_id 取出会话中对应工具调用的结果（交给 firstId 收窄）。 */
// oxlint-disable-next-line quality/no-unknown-returns
function toolResult(messages: Array<ChatMessage>, id: string): unknown {
	const message = messages.findLast((m) => m.role === "tool" && m.tool_call_id === id);
	return message ? JSON.parse(message.content ?? "null") : undefined;
}

function firstId(value: unknown, listKey: string, idKey: string): string {
	if (typeof value !== "object" || value === null || !(listKey in value)) {
		return "";
	}
	const list = Object.entries(value).find(([k]) => k === listKey)?.[1];
	if (!Array.isArray(list) || !list.length) {
		return "";
	}
	const first: unknown = list[0];
	if (typeof first !== "object" || first === null) {
		return "";
	}
	return String(Object.entries(first).find(([k]) => k === idKey)?.[1] ?? "");
}

/** 标准的 5 步剧本：解析 → 去程 → 返程 → 酒店 → 核算（选最便宜的组合）→ 作答。 */
function happyPath(answer = "### 行程概要\n北京→深圳"): Array<Turn> {
	return [
		call("parse_trip", { text: CASE1 }),
		call("search_flight", { city: "深圳", date: "2026-11-18", origin: "北京" }, "out"),
		call("search_flight", { city: "北京", date: "2026-11-19", origin: "深圳" }, "back"),
		call("search_hotel", { city: "深圳", checkin: "2026-11-18", nights: 1 }),
		(messages) =>
			call("calc_budget", {
				// 选最便宜的组合，模拟模型的选择
				outbound_flight_no: firstId(toolResult(messages, "out"), "flights", "flight_no"),
				return_flight_no: firstId(toolResult(messages, "back"), "flights", "flight_no"),
				hotel_id: firstId(toolResult(messages, "search_hotel"), "hotels", "hotel_id"),
				nights: 1,
				budget: 5000,
			}),
		{ content: answer, toolCalls: [] },
	];
}

async function collect(stream: AsyncGenerator<PlanEvent>): Promise<Array<PlanEvent>> {
	const events: Array<PlanEvent> = [];
	for await (const event of stream) {
		events.push(event);
	}
	return events;
}

describe("planStream", () => {
	it("按顺序调用 4 个工具并以 calc_budget 结果作为方案", async () => {
		const { callModel } = scripted(happyPath());
		const events = await collect(planStream(CASE1, { callModel, thinking: true, today: TODAY }));
		const final = events.at(-1);
		expect(final?.type).toBe("final");
		if (final?.type !== "final") {
			return;
		}
		expect(final.mode).toBe("agent");
		expect(final.toolCalls).toEqual([
			"parse_trip",
			"search_flight",
			"search_flight",
			"search_hotel",
			"calc_budget",
		]);
		expect(final.plan?.within_budget).toBe(true);
		expect(final.plan?.nights).toBe(1);
		expect(events.some((e) => e.type === "reasoning")).toBe(true);
	});

	it("工具结果以 tool 消息回填，并带上对应的 tool_call_id", async () => {
		const { callModel, seen } = scripted(happyPath());
		await collect(planStream(CASE1, { callModel, thinking: true, today: TODAY }));
		const lastMessages = seen.at(-1) ?? [];
		const toolIds = lastMessages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
		expect(toolIds).toEqual(["parse_trip", "out", "back", "search_hotel", "calc_budget"]);
	});

	it("识别写在正文里的工具调用", async () => {
		const turns = happyPath();
		turns[0] = {
			content: `<tool_call>{"name": "parse_trip", "arguments": {"text": "${CASE1}"}}</tool_call>`,
			toolCalls: [],
		};
		const { callModel } = scripted(turns);
		const events = await collect(planStream(CASE1, { callModel, thinking: false, today: TODAY }));
		expect(events.at(-1)?.type).toBe("final");
	});

	it("模型跳过预算核算时要求补算一次", async () => {
		const turns = happyPath();
		turns.splice(4, 0, { content: "直接给你方案：大约 3000 元", toolCalls: [] });
		const { callModel, seen } = scripted(turns);
		const events = await collect(planStream(CASE1, { callModel, thinking: true, today: TODAY }));
		expect(events.at(-1)?.type).toBe("final");
		const nudge = seen.at(5)?.at(-1);
		expect(nudge?.role).toBe("user");
		expect(nudge?.content).toContain("calc_budget");
	});

	it("模型临时故障时重试一次", async () => {
		const turns = happyPath();
		turns.unshift(new RetryableError("模型服务暂时不可用"));
		const { callModel } = scripted(turns);
		const events = await collect(planStream(CASE1, { callModel, thinking: true, today: TODAY }));
		expect(events.some((e) => e.type === "retry")).toBe(true);
		expect(events.at(-1)?.type).toBe("final");
	});

	it("工具参数错误时把错误回填给模型，而不是中断", async () => {
		const turns = happyPath();
		turns.splice(
			1,
			0,
			call("search_flight", { city: "火星", date: "2026-11-18", origin: "北京" }, "bad"),
		);
		const { callModel } = scripted(turns);
		const events = await collect(planStream(CASE1, { callModel, thinking: true, today: TODAY }));
		const bad = events.find((e) => e.type === "tool_result" && "error" in e.result);
		expect(bad?.type === "tool_result" && "error" in bad.result ? bad.result.error : "").toContain(
			"暂不支持的城市",
		);
		expect(events.at(-1)?.type).toBe("final");
	});

	it("calc_budget 不接受未查询过的航班号", async () => {
		const turns = happyPath();
		turns[4] = call("calc_budget", {
			outbound_flight_no: "XX0000",
			return_flight_no: "XX0001",
			hotel_id: "H1",
			nights: 1,
			budget: 5000,
		});
		turns.splice(5, 0, ...happyPath().slice(4, 5));
		const { callModel } = scripted(turns);
		const events = await collect(planStream(CASE1, { callModel, thinking: true, today: TODAY }));
		const rejected = events.find((e) => e.type === "tool_result" && e.name === "calc_budget");
		expect(rejected?.type === "tool_result" && "error" in rejected.result).toBe(true);
	});

	it("超过 10 个回合仍未完成时报错", async () => {
		const turns: Array<Turn> = Array.from({ length: 12 }, () =>
			call("parse_trip", { text: CASE1 }),
		);
		const { callModel } = scripted(turns);
		await expect(
			collect(planStream(CASE1, { callModel, thinking: true, today: TODAY })),
		).rejects.toThrow("10 个回合");
	});
});

describe("输入与正文解析", () => {
	it("拒绝空输入与超长输入", () => {
		expect(() => validateInput(" ")).toThrow(AgentError);
		expect(() => validateInput("字".repeat(101))).toThrow("100 字");
		expect(validateInput(" 明天去上海 ")).toBe("明天去上海");
	});

	it("正文工具调用支持 arguments 为字符串，忽略未知工具名", () => {
		const calls = parseTextToolCalls(
			String.raw`{"name": "unknown", "arguments": {}} {"name": "search_hotel", "arguments": "{\"city\": \"深圳\"}"}`,
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.arguments).toEqual({ city: "深圳" });
	});
});

describe("接口", () => {
	it("GET /api/meta 返回示例需求与模型名", async () => {
		const resp = await exports.default.fetch("https://example.com/api/meta");
		expect(resp.status).toBe(200);
		expect(await resp.json()).toMatchObject({
			examples: TEST_CASES.map((c) => c.text),
			maxInputLen: 100,
			hasApiKey: true,
			modelLabel: expect.stringContaining("GLM"),
		});
	});

	it("空需求返回 400，不调用模型", async () => {
		const resp = await exports.default.fetch("https://example.com/api/plan/stream", {
			method: "POST",
			body: JSON.stringify({ text: "" }),
		});
		expect(resp.status).toBe(400);
		expect(await resp.json()).toEqual({ error: "请输入差旅需求" });
	});

	it("离线模式通过 SSE 推送完整编排过程", async () => {
		const resp = await exports.default.fetch("https://example.com/api/plan/stream", {
			method: "POST",
			body: JSON.stringify({ text: CASE1, offline: true, today: EVENT_DAY }),
		});
		expect(resp.status).toBe(200);
		expect(resp.headers.get("Content-Type")).toContain("text/event-stream");
		const frames = (await resp.text()).split("\n\n").filter((frame) => frame.startsWith("data: "));
		const final: unknown = JSON.parse((frames.at(-1) ?? "data: null").slice(6));
		expect(prop(final, "type")).toBe("final");
		expect(prop(final, "mode")).toBe("offline");
		expect(prop(prop(final, "plan"), "total")).toBe(3350);
	});

	it("GET 规划接口返回 405", async () => {
		const resp = await exports.default.fetch("https://example.com/api/plan/stream");
		expect(resp.status).toBe(405);
	});
});
