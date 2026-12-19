/**
 * AutoPlan Agent：一轮对话内由模型自主调用工具，完成
 * 「理解需求 → 查询数据库（天气/景点/住宿/交通）→ 规划多站点路线 → 讲解行程」。按 Python 版 code/agent.py 移植。
 *
 * 模型调用以 ModelCaller 注入（线上为 Workers AI，测试中为脚本化的假模型），规划历史以 PlanSaver 注入（线上为 D1）。
 * - 兼容：模型把工具调用写在正文里（{"name":..., "arguments":...}，可带 <tool_call> 标签）也能识别
 * - 防编造：行程数据只来自 plan_itinerary；讲解中的数字逐一与工具返回的数据核对（auditNumbers）
 */
import type { Plan } from "./planner.ts";
import type { Repo } from "./repo.ts";
import { requestToDict } from "./request-parser.ts";
import type { TripRequestDict } from "./request-parser.ts";
import { Session, TOOL_NAMES, auditNumbers, toolResultText, verifyPlan } from "./tools.ts";
import type { Audit, ToolResult } from "./tools.ts";
import { WEEKDAY_CN, isoDate, prop, weekday } from "./util.ts";

export const MAX_INPUT_LEN = 200;
const MAX_STEPS = 10;
const RETRIES = 2; // 上游临时故障较常见，多重试一次
const RETRY_BACKOFF_MS = 2000;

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

// ---------------------------------------------------------------- 事件（与 Python 版 server.py 推送的 SSE 一致）

export type FinalEvent = {
	type: "final";
	answer: string;
	plan: Plan | null;
	request: TripRequestDict | null;
	audit: Audit;
	toolCalls: Array<string>;
	mode: "agent" | "offline";
	planId: number | null;
};

export type PlanEvent =
	| { type: "round"; index: number }
	| { type: "reasoning"; delta: string }
	| { type: "content"; delta: string }
	| { type: "retry"; message: string }
	| { type: "tool_call"; name: string; arguments: unknown }
	| { type: "tool_result"; name: string; result: ToolResult }
	| FinalEvent;

// ---------------------------------------------------------------- 模型接口

export type ToolCallRequest = { id: string; name: string; arguments: unknown };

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

export type ModelReply = { content: string; toolCalls: Array<ToolCallRequest> };
export type ModelDelta = { kind: "reasoning" | "content"; delta: string };

/** 调用一次模型：逐块产出思维链与正文，返回完整正文与工具调用。 */
export type ModelCaller = (
	messages: Array<ChatMessage>,
	thinking: boolean,
) => AsyncGenerator<ModelDelta, ModelReply>;

/** 把一次规划写入历史，返回记录 ID。 */
export type PlanSaver = (record: {
	text: string;
	mode: string;
	city: string | null;
	title: string;
	request: unknown;
	plan: unknown;
	answer: string;
	audit: unknown;
}) => Promise<number | null>;

export type PlanOptions = {
	repo: Repo;
	today: number;
	uiOverrides?: Record<string, unknown>;
	save?: PlanSaver;
	/** 规划某城市之前的异步准备（线上为加载该城市的高德路程矩阵）；规划器本身保持同步 */
	prepareCity?: (cityId: string) => Promise<void>;
};

/** plan_itinerary 可能用到的城市：页面确认的城市、模型 overrides 中的城市、解析出的城市。 */
async function prepareForPlan(
	session: Session,
	args: unknown,
	options: PlanOptions,
): Promise<void> {
	if (!options.prepareCity) {
		return;
	}
	const names = [
		prop(options.uiOverrides, "city"),
		prop(prop(args, "overrides"), "city"),
		session.request?.city,
	];
	const ids = new Set<string>();
	for (const name of names) {
		const city = typeof name === "string" && name ? session.repo.city(name.trim()) : undefined;
		if (city) {
			ids.add(city.id);
		}
	}
	for (const id of ids) {
		await options.prepareCity(id);
	}
}

// ---------------------------------------------------------------- 提示词

export function buildSystemPrompt(today: number, uiOverrides: Record<string, unknown>): string {
	const confirmed = Object.keys(uiOverrides).length
		? `\n用户已在页面上确认这些字段（规划器会强制采用，不要改动）：${JSON.stringify(uiOverrides)}\n`
		: "";
	return `你是旅行规划助手 AutoPlan。今天是 ${isoDate(today)}（周${WEEKDAY_CN[weekday(today)] ?? ""}）。
你能用的数据全部来自一个 SQLite 数据库（景点开放时间、闭馆日、门票、排队时长、步行强度、无障碍/AED/停车标注、天气（Open-Meteo 实时预报，覆盖今天起 16 天）、酒店、城际班次），
每条数据都有来源 ID。你的任务是理解用户需求、调用工具，生成一天（或多天）清晰可执行的行程，并用中文讲解。
${confirmed}
工作流程（如果用户只是要「找几个满足条件的地方」，parse_request 后直接调用 find_places 回答，不要生成行程；
如果用户既要排行程又要找地点（parse_request 返回 also_search=true），两件事都要做：find_places 不需要城市，可以先跨城市检索回答，
行程缺城市时再请用户补充）：
1. parse_request：传入用户原话。日期、人数、特殊需求以它的返回为准；missing 不为空时直接告诉用户缺什么，不再继续。
2. get_weather 与 search_pois：了解当天天气、哪些景点闭馆、哪些满足特殊需求。异地出行可调用 get_intercity，过夜可调用 search_hotels。
3. plan_itinerary：生成行程。若 parse_request 理解有偏差（例如漏了兴趣、人员、需求），用 overrides 修正；
   用户点名的景点放进 must_visit，明确不想去的放进 avoid。看到 warnings 时可以调整参数再规划（总共最多 3 次，系统强制）。
   如果结果里有 ignored_overrides，说明那些字段是用户在页面上确认的，不要再改；约束互相冲突时不要反复重试，直接如实说明冲突并给出建议。
   用户提到的时间约束（几点前回酒店、几点的火车/飞机、几点吃午饭）、当地特色、婴儿午睡、可能下雨等，如果 parse_request 没识别到，
   用 overrides 的 hotel_by / depart_at / lunch_at / local_food / infant_nap / rain_expected 补上。
4. 最终回答（plan_itinerary 之后）：简洁中文 Markdown，不要用表格，不要逐条复述时间线（页面会展示完整时间线）。结构：
### 行程亮点
2–3 句话概括路线思路（为什么这样排：闭馆、天气、体力、兴趣、顺路）。
### 特殊需求说明
针对腿脚不便 / 轮椅 / AED / 无障碍厕所 / 停车 逐项说明满足情况；没有特殊需求写「无」。
### 出行提醒
天气、排队、预约、warnings 中的风险点。

数据含义：步行强度 1=低、2=中、3=高（工具返回的 intensity_label / walking 字段可直接引用）；同行有老人或行动不便者时，避免推荐强度 3 的地方。

如实原则：用户说的事实（例如「某景点几点关门」）与数据库不一致时，以数据库为准，并在回答里明确指出差异；
用户的要求做不到（例如关门后才去），直接说做不到并说明原因，不要迁就。数据库里没有的东西就直说没有，不要编造。
找地点时必须说明数据局限（find_places 返回的 data_limits）。

数字规则（非常重要）：回答中出现的任何时间、价格、时长、距离、温度、人数，都必须原样来自工具返回的数据；
不要自己相加、换算单位或估算（例如把米换算成公里、把几天的步行量加总），需要总数时引用工具已给出的合计值；不确定的数字不要写。系统会把你回答中的每个数字和数据库逐一核对，找不到出处的数字会被标红。
`;
}

// ---------------------------------------------------------------- 主流程

export function validateInput(text: unknown): string {
	if (typeof text !== "string" || !text.trim()) {
		throw new AgentError("请输入出行需求", 400);
	}
	const trimmed = text.trim();
	if (Array.from(trimmed).length > MAX_INPUT_LEN) {
		throw new AgentError(`需求描述不能超过 ${MAX_INPUT_LEN} 字`, 400);
	}
	return trimmed;
}

async function finish(
	session: Session,
	text: string,
	answer: string,
	mode: "agent" | "offline",
	save: PlanSaver | undefined,
): Promise<FinalEvent> {
	// 依据 = 用户原话 + 本次会话所有工具返回 + 完整行程
	const evidence = [
		text,
		...session.evidence,
		...(session.plan ? [JSON.stringify(session.plan)] : []),
	];
	const audit = auditNumbers(answer, evidence);
	audit.plan_checks = session.plan ? verifyPlan(session.plan, session.repo) : null;
	const request = session.request ? requestToDict(session.request) : null;
	let planId: number | null = null;
	if (save && session.plan) {
		planId = await save({
			text,
			mode,
			city: session.plan.city.name,
			title: session.plan.title ?? "",
			request,
			plan: session.plan,
			answer,
			audit,
		});
	}
	return {
		type: "final",
		answer,
		plan: session.plan,
		request,
		audit,
		toolCalls: [...session.calls],
		mode,
		planId,
	};
}

/** 模型编排：产出过程事件，最后产出 final。失败抛 AgentError。 */
export async function* planStream(
	input: string,
	options: PlanOptions & { callModel: ModelCaller; thinking: boolean },
): AsyncGenerator<PlanEvent> {
	const text = validateInput(input);
	const uiOverrides = options.uiOverrides ?? {};
	const session = new Session(options.repo, options.today, uiOverrides);
	const messages: Array<ChatMessage> = [
		{ role: "system", content: buildSystemPrompt(options.today, uiOverrides) },
		{ role: "user", content: text },
	];
	let nudged = false;
	for (let step = 0; step < MAX_STEPS; step++) {
		yield { type: "round", index: step + 1 };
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
				if (call.name === "plan_itinerary") {
					await prepareForPlan(session, call.arguments, options);
				}
				const result = session.run(call.name, call.arguments);
				yield { type: "tool_result", name: call.name, result };
				messages.push({ role: "tool", tool_call_id: call.id, content: toolResultText(result) });
			}
			continue;
		}

		const answer = stripThink(content).trim();
		const ready =
			session.request !== null &&
			!session.request.missing.length &&
			session.request.intent === "plan";
		if (ready && session.plan === null && !session.searched && !nudged) {
			nudged = true; // 模型跳过了规划：要求补调一次，避免输出没有数据支撑的行程
			messages.push(
				{ role: "assistant", content: answer },
				{ role: "user", content: "请先调用 plan_itinerary 生成行程，再基于它的返回讲解。" },
			);
			continue;
		}
		if (!answer) {
			throw new AgentError("模型未给出最终回答");
		}
		yield await finish(session, text, answer, "agent", options.save);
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
				yield next.value.kind === "reasoning"
					? { type: "reasoning", delta: next.value.delta }
					: { type: "content", delta: next.value.delta };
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

/** 离线规则编排：不调用模型，按同样的工具顺序执行，讲解由模板生成。 */
export async function* planOffline(input: string, options: PlanOptions): AsyncGenerator<PlanEvent> {
	const text = validateInput(input);
	const session = new Session(options.repo, options.today, options.uiOverrides ?? {});
	const events: Array<PlanEvent> = [];
	const step = (name: string, args: Record<string, unknown>): ToolResult => {
		events.push({ type: "tool_call", name, arguments: args });
		const result = session.run(name, args);
		events.push({ type: "tool_result", name, result });
		return result;
	};
	const flush = function* (): Generator<PlanEvent> {
		yield* events.splice(0);
	};

	const req = step("parse_request", { text });
	yield* flush();
	const needs = prop(req, "needs");
	const party = prop(req, "party");
	const seniors = prop(party, "seniors");
	const preferEasy =
		prop(needs, "mobility") === true || (typeof seniors === "number" && seniors > 0);
	const needArgs = (skip: Array<string>): Record<string, unknown> =>
		Object.fromEntries(
			Object.entries(typeof needs === "object" && needs !== null ? needs : {})
				.filter(([k, v]) => v === true && !skip.includes(k))
				.map(([k]) => [k, true]),
		);
	const searchArgs = (skip: Array<string>) => ({
		city: prop(req, "city_name"),
		...needArgs(skip),
		prefer_easy: preferEasy,
		limit: prop(req, "search_limit") ?? 3,
	});

	if (prop(req, "intent") === "search") {
		const found = step("find_places", searchArgs(["mobility"]));
		yield* flush();
		yield await finish(session, text, renderSearchAnswer(found), "offline", undefined);
		return;
	}
	let found: ToolResult | null = null;
	if (prop(req, "also_search") === true) {
		found = step("find_places", searchArgs(["mobility", "wheelchair"]));
		yield* flush();
	}
	const missing = prop(req, "missing");
	if (Array.isArray(missing) && missing.length) {
		const list = missing.map(String).join("、");
		const ask = `排行程还缺少：${list}，请补充后我再为你排一天。`;
		const answer = found
			? `${renderSearchAnswer(found)}\n### 行程\n${ask}`
			: `需求缺少：${list}，请补充后重试。`;
		yield await finish(session, text, answer, "offline", undefined);
		return;
	}
	const city = prop(req, "city_name");
	step("get_weather", { city, date: prop(req, "date") });
	step("search_pois", { city, date: prop(req, "date") });
	const originName = prop(req, "origin_name");
	if (originName) {
		step("get_intercity", { origin: originName, city });
	}
	const days = prop(req, "days");
	if ((typeof days === "number" ? days : 1) > 1 || originName) {
		step("search_hotels", { city });
	}
	await prepareForPlan(session, {}, options);
	const result = step("plan_itinerary", {});
	yield* flush();
	const error = prop(result, "error");
	if (typeof error === "string") {
		throw new AgentError(error, 400);
	}
	if (!session.plan) {
		throw new AgentError("规划失败", 400);
	}
	let answer = renderOfflineAnswer(session.plan);
	if (found) {
		answer += `\n${renderSearchAnswer(found)}`;
	}
	yield await finish(session, text, answer, "offline", options.save);
}

const asList = (value: unknown): Array<unknown> => (Array.isArray(value) ? value : []);
const asText = (value: unknown): string =>
	typeof value === "string" ? value : String(value ?? "");

/** 离线模式「找地点」的模板回答：结果不足时直说，并说明数据局限。 */
export function renderSearchAnswer(found: ToolResult): string {
	const labels: Record<string, string> = {
		aed: "配有 AED",
		accessible_toilet: "有无障碍厕所",
		parking: "有停车场",
		wheelchair: "轮椅可通行",
	};
	const crit =
		asList(found.criteria)
			.map((c) => labels[asText(c)] ?? asText(c))
			.join("、") || "（未识别到设施条件）";
	const cities = asList(found.searched_cities).map(asText);
	const places = asList(found.places);
	const lines = [
		"### 查找结果",
		`条件：${crit}；范围：${cities.join("、")}` +
			(found.prefer_easy ? "；同行有老人或行动不便者，优先步行强度低的地方" : "") +
			"。",
	];
	if (!places.length) {
		lines.push("数据库里**没有**同时满足这些条件的地方。");
	} else {
		lines.push(
			`数据库中共有 ${asText(found.total_matched)} 处满足条件，以下列出 ${places.length} 处：`,
			...places.map(
				(p) =>
					`- **${asText(prop(p, "name"))}**（${asText(prop(p, "city"))} · ${asText(prop(p, "kind"))} · ${asText(prop(p, "area"))}）`,
			),
		);
		if (!found.enough) {
			lines.push("满足条件的地方不够你要的数量，数据库里只有这些。");
		}
	}
	lines.push("### 数据说明", `- ${asText(found.data_limits)}`);
	if (cities.length > 1) {
		lines.push("- 你没有指定城市，以上结果跨城市检索；告诉我城市可以只看当地。");
	}
	return lines.join("\n");
}

/** 离线模式的模板讲解，所有数字直接取自规划结果。 */
export function renderOfflineAnswer(plan: Plan): string {
	const req = plan.request;
	const stops = plan.days.flatMap((d) => d.items).filter((x) => x.type === "stop");
	const lines = ["### 行程亮点"];
	const names = stops.map((s) => s.name).join("、") || "（无可安排景点）";
	lines.push(`共 ${plan.days.length} 天、${stops.length} 个站点：${names}。`);
	const reasons: Array<string> = [];
	if (plan.excluded.length) {
		const closed = plan.excluded
			.filter((e) => e.reasons.some((r) => r.includes("闭馆") || r.includes("休市")))
			.map((e) => e.name);
		if (closed.length) {
			reasons.push(`${closed.join("、")} 遇闭馆日，已避开`);
		}
	}
	for (const d of plan.days) {
		if (d.weather && d.weather.condition.includes("雨")) {
			reasons.push(`${d.date} ${d.weather.condition}，优先安排室内景点`);
		}
	}
	if (req && req.interests.length) {
		reasons.push(`按兴趣「${req.interests.join("、")}」优先排序`);
	}
	if (reasons.length) {
		lines.push(`排序依据：${reasons.join("；")}。`);
	}
	lines.push("### 特殊需求说明");
	if (plan.needs_coverage.length) {
		for (const c of plan.needs_coverage) {
			const tail = c.missing.length ? `，未满足：${c.missing.join("、")}` : "，全部满足";
			lines.push(`- ${c.label}：${c.covered}/${c.total} 个地点满足${tail}`);
		}
	} else {
		lines.push("- 无");
	}
	lines.push("### 出行提醒");
	const w = plan.warnings.length;
	const n = plan.notes.length;
	lines.push(w + n ? `共 ${w} 条风险提醒、${n} 条注意事项，逐条列在「出行提醒」中。` : "无");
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
