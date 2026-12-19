/**
 * AutoPlan · Cloudflare Workers 版。接口与 Python 版 code/server.py 一致，前端（Next.js 静态导出）直接复用：
 *
 *   GET  /api/meta              示例、城市、模型配置、基准日期
 *   POST /api/parse             {"text"} → 规则解析结果（前端用来预填表单）
 *   POST /api/plan/stream       {"text", "overrides"?, "offline"?, "thinking"?, "today"?} → SSE 推送规划过程
 *   GET  /api/plans             规划历史（D1 plans 表）
 *   GET  /api/plans/<id>        某次规划的完整结果
 *   GET  /api/db/stats          各表行数
 *   GET  /api/db/table/<name>   浏览数据库表（只读）
 *   其他路径：前端静态文件
 */
import { env } from "cloudflare:workers";
import {
	AgentError,
	MAX_INPUT_LEN,
	RetryableError,
	planOffline,
	planStream,
	validateInput,
} from "./agent.ts";
import type { ChatMessage, ModelCaller, ModelReply, PlanEvent, ToolCallRequest } from "./agent.ts";
import { EXAMPLES } from "./cases.ts";
import { Repo, getPlan, listPlans, loadDataset, savePlan, tableRows, tableStats } from "./repo.ts";
import {
	NEED_LABELS,
	PACE_LABELS,
	TRANSPORT_LABELS,
	parseRequest,
	requestToDict,
} from "./request-parser.ts";
import { TOOL_SCHEMAS } from "./tools.ts";
import { refreshWeather } from "./weather.ts";
import { loadRoutes, refreshRoutes, routeCities } from "./amap.ts";
import { refreshOrigins } from "./origins.ts";
import { refreshOsm } from "./osm.ts";
import { asString, errorMessage, isoDate, parseIsoDate, prop, todayInChina } from "./util.ts";

const MAX_BODY = 8192;
// 页面可确认的需求字段（其余字段一律忽略）
const OVERRIDE_KEYS = new Set([
	"city",
	"origin",
	"date",
	"days",
	"start_time",
	"end_time",
	"party",
	"needs",
	"transport",
	"pace",
	"interests",
	"must_visit",
	"avoid",
]);

/** 每日免费额度用完（Workers AI 错误码 4006）时重试无意义，直接提示。 */
const QUOTA_PATTERN = /4006|neurons|daily free allocation/i;

/**
 * 读取数据库并保证实时天气足够新，返回 Repo。
 * 基准日期默认为北京时间的今天；请求可传 today（YYYY-MM-DD）固定日期，用于复现评测
 * （例如 2026-11-14 时使用数据库中的天气样例，结果与 Python 版一致）。
 */
async function openRepo(todayOverride?: unknown): Promise<{ repo: Repo; today: number }> {
	const realToday = todayInChina();
	const today = parseIsoDate(asString(todayOverride) ?? "") ?? realToday;
	const data = await refreshWeather(env.DB, await loadDataset(env.DB), isoDate(realToday));
	// 复现评测（固定了 today）时不扩充出发地、不估算城际交通，结果与 Python 版一致
	const reproducible = parseIsoDate(asString(todayOverride) ?? "") !== undefined;
	return {
		repo: new Repo(data, {
			weatherFrom: isoDate(today),
			extendOrigins: !reproducible,
			osm: !reproducible,
		}),
		today,
	};
}

/**
 * 规划前按城市加载高德路程矩阵。复现评测（请求固定了 today）时不加载，只用估算，结果与 Python 版一致。
 */
function routePreparer(
	repo: Repo,
	reproducible: boolean,
): ((cityId: string) => Promise<void>) | undefined {
	if (reproducible) {
		return undefined;
	}
	const cities = new Set(routeCities(repo.data));
	return async (cityId) => {
		if (cities.has(cityId) && !repo.hasRoutes(cityId)) {
			repo.attachRoutes(cityId, await loadRoutes(env.DB, cityId));
		}
	};
}

export default {
	async fetch(request): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;
		try {
			if (request.method === "GET") {
				return await handleGet(path, url);
			}
			if (request.method === "POST") {
				return await handlePost(path, request);
			}
			return json(405, { error: "method not allowed" });
		} catch (error) {
			if (error instanceof AgentError) {
				return json(error.status, { error: error.message });
			}
			if (error instanceof RangeError) {
				return json(400, { error: error.message });
			}
			throw error;
		}
	},

	/** 定时任务：每月刷新 OSM 设施与全国出发地，分批刷新高德路程矩阵（每次最多 40 次调用，缺失或超过一个月的才抓取）。 */
	async scheduled(): Promise<void> {
		// OSM 设施不需要 Key，与高德数据的刷新互不影响
		try {
			const osm = await refreshOsm(env.DB, await loadDataset(env.DB));
			if (Object.keys(osm).length) {
				console.log(`OSM 设施已刷新：${JSON.stringify(osm)}`);
			}
		} catch (error) {
			console.warn(`OSM 设施刷新失败：${errorMessage(error)}`);
		}
		if (!env.AMAP_KEY || !env.AMAP_SECRET) {
			console.warn("未配置 AMAP_KEY / AMAP_SECRET，跳过高德数据刷新");
			return;
		}
		const cred = { key: env.AMAP_KEY, secret: env.AMAP_SECRET };
		// 两项刷新互不影响：一项失败时另一项照常进行
		try {
			const count = await refreshOrigins(env.DB, cred);
			if (count) {
				console.log(`全国出发地列表已刷新：${count} 个城市`);
			}
		} catch (error) {
			console.warn(`全国出发地列表刷新失败：${errorMessage(error)}`);
		}
		const report = await refreshRoutes(env.DB, await loadDataset(env.DB), cred);
		console.log(`高德路程矩阵刷新：${JSON.stringify(report)}`);
	},
} satisfies ExportedHandler;

async function handleGet(path: string, url: URL): Promise<Response> {
	const db = env.DB;
	if (path === "/api/meta") {
		const { repo, today } = await openRepo();
		return json(200, {
			examples: EXAMPLES,
			maxInputLen: MAX_INPUT_LEN,
			today: isoDate(today),
			hasApiKey: true,
			model: env.MODEL_LABEL,
			modelLabel: env.MODEL_LABEL,
			modelShort: env.MODEL_SHORT,
			thinkingDefault: true,
			cities: repo.cities().map((c) => ({
				id: c.id,
				name: c.name,
				country: c.country,
				currency: c.currency,
				originOnly: Boolean(c.origin_only),
			})),
			needs: NEED_LABELS,
			paces: PACE_LABELS,
			transports: TRANSPORT_LABELS,
			weatherRange: repo.weatherRange(),
			// 扩充的全国出发地（仅 Cloudflare 版），前端按省份分组显示
			originCities: repo
				.originCities()
				.map((o) => ({ id: o.id, name: o.name, province: o.province })),
		});
	}
	if (path === "/api/plans") {
		return json(200, { plans: await listPlans(db) });
	}
	const planMatch = /^\/api\/plans\/(\d+)$/.exec(path);
	if (planMatch) {
		const plan = await getPlan(db, Number(planMatch[1]));
		return plan ? json(200, plan) : json(404, { error: "not found" });
	}
	if (path === "/api/db/stats") {
		return json(200, { stats: await tableStats(db), path: "Cloudflare D1 · autoplan" });
	}
	const tableMatch = /^\/api\/db\/table\/(\w+)$/.exec(path);
	if (tableMatch) {
		const limit = Math.min(Number(url.searchParams.get("limit") ?? "500") || 500, 1000);
		return json(200, {
			table: tableMatch[1],
			rows: await tableRows(db, tableMatch[1] ?? "", limit),
		});
	}
	return json(404, { error: "not found" });
}

async function readBody(request: Request): Promise<object> {
	const raw = await request.text();
	if (!raw || raw.length > MAX_BODY) {
		throw new AgentError("请求体为空或过大", 400);
	}
	let body: unknown;
	try {
		body = JSON.parse(raw);
	} catch {
		throw new AgentError("请求格式错误", 400);
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new AgentError("请求格式错误", 400);
	}
	return body;
}

async function handlePost(path: string, request: Request): Promise<Response> {
	if (path !== "/api/parse" && path !== "/api/plan/stream") {
		return json(404, { error: "not found" });
	}
	// 页面公开后任何人都能调用，按来源 IP 限流，保护每日免费额度（解析很便宜，只限流规划）
	if (path === "/api/plan/stream") {
		const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
		const { success } = await env.RATE_LIMITER.limit({ key: ip });
		if (!success) {
			return json(429, { error: "请求过于频繁，请稍后再试" });
		}
	}
	const body = await readBody(request);
	const { repo, today } = await openRepo(prop(body, "today"));
	if (path === "/api/parse") {
		const text = validateInput(prop(body, "text"));
		return json(200, { request: requestToDict(parseRequest(text, today, repo)) });
	}

	const rawOverrides = prop(body, "overrides");
	const uiOverrides: Record<string, unknown> =
		typeof rawOverrides === "object" && rawOverrides !== null && !Array.isArray(rawOverrides)
			? Object.fromEntries(Object.entries(rawOverrides).filter(([k]) => OVERRIDE_KEYS.has(k)))
			: {};
	const thinkingArg = prop(body, "thinking");
	const text = asString(prop(body, "text")) ?? "";
	const options = {
		repo,
		today,
		uiOverrides,
		save: (record: Parameters<typeof savePlan>[1]) => savePlan(env.DB, record),
		prepareCity: routePreparer(repo, prop(body, "today") !== undefined),
	};
	const events =
		prop(body, "offline") === true
			? planOffline(text, options)
			: planStream(text, {
					...options,
					callModel: workersAi,
					thinking: typeof thinkingArg === "boolean" ? thinkingArg : true,
				});
	return streamEvents(events);
}

/** SSE，每个事件一行 JSON：round / reasoning / content / retry / tool_call / tool_result / final / error */
async function streamEvents(events: AsyncGenerator<PlanEvent>): Promise<Response> {
	// 推送开始前就能发现的错误（如输入校验），以普通 JSON + 4xx/5xx 返回
	let first: IteratorResult<PlanEvent>;
	try {
		first = await events.next();
	} catch (error) {
		if (error instanceof AgentError) {
			return json(error.status, { error: error.message });
		}
		throw error;
	}
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();
	const encoder = new TextEncoder();
	const send = (data: object) => writer.write(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));

	// 不 await：响应先返回给浏览器，事件随规划进度逐个写入
	void (async () => {
		try {
			if (!first.done) {
				await send(first.value);
			}
			for await (const event of events) {
				await send(event);
			}
		} catch (error) {
			await send({ type: "error", message: errorMessage(error) }).catch(() => {});
		} finally {
			await writer.close().catch(() => {}); // 浏览器中途关闭页面时写入会失败，忽略
		}
	})();

	return new Response(readable, {
		headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
	});
}

// ---------------------------------------------------------------- Workers AI

type ToolCallSlot = { id: string; name: string; arguments: string };

/** 以流式 function calling 调用 Workers AI：逐块产出思维链与正文，返回正文与拼接好的工具调用。 */
const workersAi: ModelCaller = async function* (messages: Array<ChatMessage>, thinking: boolean) {
	let stream: ReadableStream<unknown>;
	try {
		stream = await env.AI.run(env.MODEL, {
			messages,
			tools: TOOL_SCHEMAS,
			tool_choice: "auto",
			stream: true,
			max_tokens: 4096,
			temperature: 0.2,
			// GLM / Qwen 等模型通过 chat template 开关思考
			chat_template_kwargs: { enable_thinking: thinking },
		});
	} catch (error) {
		const message = errorMessage(error);
		if (QUOTA_PATTERN.test(message)) {
			throw new AgentError("今日免费模型额度已用完，请明天再试，或切换到「离线规则模式」体验", 429);
		}
		throw new RetryableError(`模型服务暂时不可用（${message}）`);
	}

	let content = "";
	const slots = new Map<number, ToolCallSlot>(); // 流式 tool_calls 按 index 分片到达，需要拼接
	for await (const data of sseData(stream)) {
		if (data === "[DONE]") {
			break;
		}
		let chunk: unknown;
		try {
			chunk = JSON.parse(data);
		} catch {
			continue;
		}
		const choices = prop(chunk, "choices");
		const delta = Array.isArray(choices) ? prop(choices[0], "delta") : undefined;
		if (!delta) {
			const legacy = asString(prop(chunk, "response"));
			if (legacy) {
				content += legacy;
				yield { kind: "content", delta: legacy };
			}
			continue;
		}
		const reasoning =
			asString(prop(delta, "reasoning_content")) ?? asString(prop(delta, "reasoning"));
		if (reasoning) {
			yield { kind: "reasoning", delta: reasoning };
		}
		const text = asString(prop(delta, "content"));
		if (text) {
			content += text;
			yield { kind: "content", delta: text };
		}
		const pieces = prop(delta, "tool_calls");
		if (!Array.isArray(pieces)) {
			continue;
		}
		for (const piece of pieces) {
			const index = prop(piece, "index");
			const key = typeof index === "number" ? index : slots.size;
			const slot = slots.get(key) ?? { id: "", name: "", arguments: "" };
			slot.id = asString(prop(piece, "id")) || slot.id;
			const fn = prop(piece, "function");
			slot.name += asString(prop(fn, "name")) ?? "";
			const args = prop(fn, "arguments");
			// 个别模型一次性给出已解析的对象而不是 JSON 字符串
			slot.arguments +=
				typeof args === "string" ? args : args === undefined ? "" : JSON.stringify(args);
			slots.set(key, slot);
		}
	}

	const toolCalls: Array<ToolCallRequest> = [...slots.entries()]
		.toSorted(([a], [b]) => a - b)
		.map(([i, slot]) => ({
			id: slot.id || `call_${i}`,
			name: slot.name.trim(),
			arguments: parseArguments(slot.arguments),
		}));
	const reply: ModelReply = { content, toolCalls };
	return reply;
};

// 工具参数在这里只做 JSON 解析，取值由工具层校验
// oxlint-disable-next-line quality/no-unknown-returns
function parseArguments(raw: string): unknown {
	try {
		return raw ? JSON.parse(raw) : {};
	} catch {
		return { _raw: raw }; // 交给工具层报“参数不正确”，让模型自行修正
	}
}

/** 把 SSE 字节流拆成每个事件的 data 字段。 */
async function* sseData(stream: ReadableStream<unknown>): AsyncGenerator<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	for (;;) {
		const { value, done } = await reader.read();
		if (ArrayBuffer.isView(value)) {
			buffer += decoder.decode(value, { stream: true });
		} else if (typeof value === "string") {
			buffer += value;
		}
		let newline = buffer.indexOf("\n");
		while (newline >= 0) {
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (line.startsWith("data:")) {
				yield line.slice(5).trim();
			}
			newline = buffer.indexOf("\n");
		}
		if (done) {
			break;
		}
	}
	const rest = buffer.trim();
	if (rest.startsWith("data:")) {
		yield rest.slice(5).trim();
	}
}

function json(status: number, data: unknown): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8" },
	});
}
