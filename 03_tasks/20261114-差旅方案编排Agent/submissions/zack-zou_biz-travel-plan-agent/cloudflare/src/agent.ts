/**
 * 差旅方案编排 Agent：一轮对话内由模型自主调用工具，完成
 * 「解析需求 → 查航班 → 查酒店 → 算预算 → 输出方案」。按 Python 版 code/agent.py 移植。
 *
 * 模型调用以 ModelCaller 注入（线上为 Workers AI，测试中为脚本化的假模型），本模块不依赖运行环境。
 * - 兼容：若模型不走原生 tool_calls、而是在正文里输出 {"name": ..., "arguments": ...}，同样识别为工具调用
 * - 防幻觉：最终方案的价格以 calc_budget 的结果为准；模型未核算预算就作答时会被要求补算
 */
import { Session, TOOL_NAMES, ToolError, recommend, toolResultText } from "./tools.ts";
import type { BudgetPlan, ParsedTrip, ToolOutput } from "./tools.ts";
import { DataError } from "./travel-data.ts";
import type { TripRequest } from "./trip-parser.ts";
import { WEEKDAY_CN, fmtG, isoDate, prop, pyFloat, weekday } from "./util.ts";

export const MAX_INPUT_LEN = 100;
const MAX_STEPS = 10; // 单轮对话内模型最多发起的回合数（每回合可含多个工具调用）
const RETRIES = 1;
const RETRY_BACKOFF_MS = 2000;

/** 规划失败，message 可直接展示给用户。 */
export class AgentError extends Error {
	constructor(
		message: string,
		readonly status = 502,
	) {
		super(message);
	}
}

/** 可重试的模型错误（上游临时故障）；不可重试的错误请抛 AgentError。 */
export class RetryableError extends Error {}

// ---------------------------------------------------------------- 事件

export type PlanEvent =
	| { type: "reasoning"; delta: string }
	| { type: "retry"; message: string }
	| { type: "tool_call"; name: string; arguments: unknown }
	| { type: "tool_result"; name: string; result: ToolOutput }
	| FinalEvent;

export interface FinalEvent {
	type: "final";
	/** 面向用户的文字方案 */
	answer: string;
	/** 最后一次 calc_budget 的结构化结果 */
	plan: BudgetPlan | null;
	/** 模型编排时为解析结果；离线编排时与 Python 版一致，为 parse_trip 工具的完整返回 */
	trip: TripRequest | ParsedTrip | null;
	toolCalls: Array<string>;
	/** "agent"（模型编排）或 "offline"（规则编排，未调用模型） */
	mode: "agent" | "offline";
}

// ---------------------------------------------------------------- 模型接口

export interface ToolCallRequest {
	id: string;
	name: string;
	arguments: unknown;
}

/** OpenAI 兼容的对话消息（与 Workers AI 的 ChatCompletionMessageParam 兼容）。 */
export type ChatMessage =
	| { role: "system"; content: string }
	| { role: "user"; content: string }
	| {
			role: "assistant";
			content: string | null;
			tool_calls?: Array<{
				id: string;
				type: "function";
				function: { name: string; arguments: string };
			}>;
	  }
	| { role: "tool"; content: string; tool_call_id: string };

export interface ModelReply {
	content: string;
	toolCalls: Array<ToolCallRequest>;
}

/** 调用一次模型：逐块产出思维链，返回正文与工具调用。 */
export type ModelCaller = (
	messages: Array<ChatMessage>,
	thinking: boolean,
) => AsyncGenerator<string, ModelReply>;

// ---------------------------------------------------------------- 提示词

export function buildSystemPrompt(today: number): string {
	return `你是企业差旅方案编排助手。今天是 ${isoDate(today)}（周${WEEKDAY_CN[weekday(today)] ?? ""}）。
用户会用一句话描述出差需求，你需要调用工具完成规划，并给出一个符合预算的推荐方案。

工作流程（必须按顺序调用工具，不要凭空编造航班、酒店或价格）：
1. parse_trip：传入用户原话。日期、天数、晚数一律以它的返回为准，不要自己推算星期几。
   若返回的 missing 不为空，直接告诉用户缺少哪些信息，不再继续。
2. search_flight 查去程：city=目的地，origin=出发地，date=depart_date。
3. search_flight 查返程：city=出发地，origin=目的地，date=return_date。
4. search_hotel：city=目的地，checkin=depart_date，nights=nights（N 天行程 = N-1 晚）。
5. 选择组合：去程避免 07:00 前和 21:00 后的航班；返程尽量在最后一天 14:00~21:00 起飞，便于当天办完事、又不至于半夜到家；
   酒店优先 经济型/舒适型/高档型 中评分高、离办事地点近的；在不超预算的前提下兼顾舒适度。
6. calc_budget：传入所选航班号、hotel_id、nights、budget 核算总价。超预算就换更便宜的组合再算，
   直到不超预算；如果最便宜的组合也超预算，用最便宜的组合，并明确告诉用户超出多少、给出调整建议。

最终回答（calc_budget 之后），用简洁中文 Markdown，不要用表格，结构如下：
### 行程概要
出发地→目的地、日期、天数/晚数、事由
### 推荐航班
去程、返程各一行：航班号、航司、起降时间、价格
### 推荐酒店
名称、档次、评分、每晚价格 × 晚数
### 预算核算
照抄 calc_budget 的 formula，并写明 预算内/超标 及结余或超出金额
### 提示
parse_trip 返回的 notes（如时间紧、周末溢价、距离近可坐高铁）和你的建议；没有则写“无”。
`;
}

// ---------------------------------------------------------------- 主流程

export function validateInput(text: unknown): string {
	if (typeof text !== "string" || !text.trim()) {
		throw new AgentError("请输入差旅需求", 400);
	}
	const trimmed = text.trim();
	if (Array.from(trimmed).length > MAX_INPUT_LEN) {
		throw new AgentError(`需求描述不能超过 ${MAX_INPUT_LEN} 字`, 400);
	}
	return trimmed;
}

/** Agent 编排：产出 reasoning / retry / tool_call / tool_result 事件，最后产出 final。失败抛 AgentError。 */
export async function* planStream(
	input: string,
	options: { callModel: ModelCaller; thinking: boolean; today: number },
): AsyncGenerator<PlanEvent> {
	const text = validateInput(input);
	const session = new Session(options.today);
	const messages: Array<ChatMessage> = [
		{ role: "system", content: buildSystemPrompt(options.today) },
		{ role: "user", content: text },
	];
	let nudged = false;
	for (let step = 0; step < MAX_STEPS; step++) {
		const reply = yield* callWithRetry(messages, options);
		let { content, toolCalls } = reply;
		if (!toolCalls.length) {
			toolCalls = parseTextToolCalls(content);
			if (toolCalls.length) {
				content = "";
			}
		}
		if (toolCalls.length) {
			messages.push({
				role: "assistant",
				content: content || null,
				tool_calls: toolCalls.map((c) => ({
					id: c.id,
					type: "function",
					function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
				})),
			});
			for (const call of toolCalls) {
				yield { type: "tool_call", name: call.name, arguments: call.arguments };
				const result = session.run(call.name, call.arguments);
				yield { type: "tool_result", name: call.name, result };
				messages.push({ role: "tool", tool_call_id: call.id, content: toolResultText(result) });
			}
			continue;
		}

		const answer = stripThink(content).trim();
		const incomplete =
			session.trip !== null && !session.trip.missing.length && session.lastBudget === null;
		if (incomplete && !nudged) {
			// 模型跳过了预算核算：要求补算一次，避免输出未经核算的价格
			nudged = true;
			messages.push(
				{ role: "assistant", content: answer },
				{
					role: "user",
					content: "请先查询航班和酒店，并调用 calc_budget 核算所选组合的总价，再给出最终方案。",
				},
			);
			continue;
		}
		if (!answer) {
			throw new AgentError("模型未给出最终方案");
		}
		yield {
			type: "final",
			answer,
			plan: session.lastBudget,
			trip: session.trip,
			toolCalls: [...session.calls],
			mode: "agent",
		};
		return;
	}
	throw new AgentError(`模型在 ${MAX_STEPS} 个回合内未完成规划`);
}

async function* callWithRetry(
	messages: Array<ChatMessage>,
	options: { callModel: ModelCaller; thinking: boolean },
): AsyncGenerator<PlanEvent, ModelReply> {
	let lastError: Error | undefined;
	for (let attempt = 0; attempt <= RETRIES; attempt++) {
		if (attempt) {
			yield { type: "retry", message: lastError?.message ?? "重试" };
			await new Promise<void>((resolve) => {
				setTimeout(resolve, RETRY_BACKOFF_MS * attempt);
			});
		}
		try {
			const stream = options.callModel(messages, options.thinking);
			for (;;) {
				const next = await stream.next();
				if (next.done) {
					return next.value;
				}
				yield { type: "reasoning", delta: next.value };
			}
		} catch (error) {
			if (error instanceof RetryableError) {
				lastError = error;
				continue;
			}
			throw error;
		}
	}
	throw new AgentError(lastError?.message ?? "模型服务暂时不可用");
}

/** 离线规则编排：不调用模型，按同样的工具顺序执行，供无模型额度时体验与评测对照。 */
export async function* planOffline(input: string, today: number): AsyncGenerator<PlanEvent> {
	const text = validateInput(input);
	const session = new Session(today);
	const events: Array<PlanEvent> = [];
	const step = (name: string, args: Record<string, string | number | null>): ToolOutput => {
		events.push({ type: "tool_call", name, arguments: args });
		const result = session.run(name, args);
		events.push({ type: "tool_result", name, result });
		return result;
	};

	const tripResult = step("parse_trip", { text });
	const trip = session.trip;
	if (!trip || !isParsedTrip(tripResult)) {
		throw new AgentError("需求解析失败", 400);
	}
	if (trip.missing.length) {
		yield* events;
		yield {
			type: "final",
			answer: `需求缺少：${trip.missing.join("、")}，请补充后重试。`,
			plan: null,
			trip: tripResult,
			toolCalls: [...session.calls],
			mode: "offline",
		};
		return;
	}
	let ref: BudgetPlan;
	try {
		ref = recommend(trip);
	} catch (error) {
		if (error instanceof ToolError || error instanceof DataError) {
			throw new AgentError(error.message, 400);
		}
		throw error;
	}
	const { origin, destination, depart_date: departDate, return_date: returnDate } = trip;
	step("search_flight", { city: destination, date: departDate, origin });
	step("search_flight", { city: origin, date: returnDate, origin: destination });
	if (trip.nights) {
		step("search_hotel", { city: destination, checkin: departDate, nights: trip.nights });
	}
	step("calc_budget", {
		outbound_flight_no: ref.outbound.flight_no,
		return_flight_no: ref.return.flight_no,
		hotel_id: ref.hotel ? ref.hotel.hotel_id : null,
		nights: trip.nights,
		budget: trip.budget,
	});
	const plan = session.lastBudget;
	if (!plan) {
		throw new AgentError("预算核算失败");
	}
	yield* events;
	yield {
		type: "final",
		answer: renderReport(tripResult, plan),
		plan,
		trip: tripResult,
		toolCalls: [...session.calls],
		mode: "offline",
	};
}

function isParsedTrip(result: ToolOutput): result is ParsedTrip {
	return "raw_text" in result;
}

const flight = (f: BudgetPlan["outbound"]) =>
	`${f.flight_no} ${f.airline} ${f.date} ${f.depart_time}→${f.arrive_time}，¥${f.price}`;

/** 离线模式的模板化方案文字，结构与提示词要求模型输出的一致。 */
export function renderReport(trip: ParsedTrip, plan: BudgetPlan): string {
	const { outbound: out, return: back, hotel } = plan;
	const lines = [
		"### 行程概要",
		`${trip.origin}→${trip.destination}，${trip.depart_date}（${trip.depart_weekday ?? ""}）出发，` +
			`${trip.days} 天 ${trip.nights} 晚，${trip.return_date} 返程` +
			(trip.purpose ? `，事由：${trip.purpose}` : ""),
		"### 推荐航班",
		`- 去程：${flight(out)}`,
		`- 返程：${flight(back)}`,
		"### 推荐酒店",
		hotel
			? `- ${hotel.name}（${hotel.tier}，评分 ${pyFloat(hotel.rating)}，${hotel.district}），` +
				`¥${hotel.price_per_night} × ${plan.nights} 晚 = ¥${hotel.total_price}`
			: "- 当天往返，无需住宿",
		"### 预算核算",
		`- ${plan.formula}`,
		plan.within_budget
			? `- ✅ 预算内，结余 ¥${fmtG(plan.remaining)}`
			: `- ⚠️ 超标 ¥${fmtG(plan.over_amount)}`,
		"### 提示",
	];
	const tips = [...trip.notes];
	if (!plan.within_budget) {
		tips.push(
			"已选最便宜的航班与酒店组合仍超预算，建议申请追加预算，或改为工作日出行、改乘高铁、缩短住宿",
		);
	}
	lines.push(...(tips.length ? tips.map((t) => `- ${t}`) : ["- 无"]));
	return lines.join("\n");
}

// ---------------------------------------------------------------- 正文中的工具调用

/** 兼容模型把工具调用写在正文里的情况，如 <tool_call>{"name": "...", "arguments": {...}}</tool_call>。 */
export function parseTextToolCalls(content: string): Array<ToolCallRequest> {
	const body = stripThink(content);
	const calls: Array<ToolCallRequest> = [];
	let i = body.indexOf("{");
	while (i !== -1) {
		const end = jsonObjectEnd(body, i);
		let obj: unknown;
		if (end !== undefined) {
			try {
				obj = JSON.parse(body.slice(i, end));
			} catch {
				obj = undefined;
			}
		}
		if (obj === undefined || end === undefined) {
			i = body.indexOf("{", i + 1);
			continue;
		}
		const name = prop(obj, "name");
		if (typeof name === "string" && TOOL_NAMES.has(name)) {
			let args: unknown = prop(obj, "arguments") ?? prop(obj, "parameters") ?? {};
			if (typeof args === "string") {
				try {
					const parsed: unknown = JSON.parse(args);
					args = parsed;
				} catch {
					args = { _raw: args };
				}
			}
			calls.push({ id: `text_call_${calls.length}`, name, arguments: args });
		}
		i = body.indexOf("{", end);
	}
	return calls;
}

/** 从 start 处的 { 开始，找到与之配对的 } 之后的位置（跳过字符串内的括号）。 */
function jsonObjectEnd(text: string, start: number): number | undefined {
	let depth = 0;
	let inString = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (ch === "\\") {
				i++;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
		} else if (ch === "{") {
			depth++;
		} else if (ch === "}") {
			depth--;
			if (depth === 0) {
				return i + 1;
			}
		}
	}
	return undefined;
}

export function stripThink(content: string): string {
	return content.replaceAll(/<think>[\s\S]*?<\/think>/g, "");
}
