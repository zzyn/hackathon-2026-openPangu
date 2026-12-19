/**
 * 差旅方案编排 Agent · Cloudflare Workers 版。
 *
 * 接口与 Python 版 code/server.py 一致，前端 code/static/index.html 直接复用：
 *   GET  /api/meta          示例需求、默认思考模式、模型名
 *   POST /api/plan/stream   {"text", "thinking"?, "offline"?}，以 SSE 推送编排过程
 * 其余路径由静态资源（index.html）处理。
 */
import { env } from "cloudflare:workers";
import { AgentError, MAX_INPUT_LEN, RetryableError, planOffline, planStream } from "./agent.ts";
import type { ChatMessage, ModelCaller, ModelReply, PlanEvent, ToolCallRequest } from "./agent.ts";
import { TEST_CASES } from "./cases.ts";
import { TOOL_SCHEMAS } from "./tools.ts";
import { asString, errorMessage, parseIsoDate, prop, todayInChina } from "./util.ts";

const MAX_BODY = 4096;

/** 每日免费额度用完（Workers AI 错误码 4006）时重试无意义，直接提示。 */
const QUOTA_PATTERN = /4006|neurons|daily free allocation/i;

export default {
	async fetch(request): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (pathname === "/api/meta" && request.method === "GET") {
			return json(200, {
				examples: TEST_CASES.map((c) => c.text),
				maxInputLen: MAX_INPUT_LEN,
				thinkingDefault: true,
				hasApiKey: true,
				model: env.MODEL_LABEL,
				modelLabel: env.MODEL_LABEL,
				modelShort: env.MODEL_SHORT,
			});
		}
		if (pathname === "/api/plan/stream") {
			if (request.method !== "POST") {
				return json(405, { error: "method not allowed" });
			}
			return handlePlan(request);
		}
		return json(404, { error: "not found" });
	},
} satisfies ExportedHandler;

async function handlePlan(request: Request): Promise<Response> {
	// 页面公开后任何人都能调用，按来源 IP 限流，保护每日免费额度
	const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
	const { success } = await env.RATE_LIMITER.limit({ key: ip });
	if (!success) {
		return json(429, { error: "请求过于频繁，请稍后再试" });
	}

	const raw = await request.text();
	if (!raw || raw.length > MAX_BODY) {
		return json(400, { error: "请求体为空或过大" });
	}
	let body: unknown;
	try {
		body = JSON.parse(raw);
	} catch {
		return json(400, { error: "请求格式错误" });
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return json(400, { error: "请求格式错误" });
	}
	const text = asString(prop(body, "text")) ?? "";
	const thinkingArg = prop(body, "thinking");
	const thinking = typeof thinkingArg === "boolean" ? thinkingArg : true;
	// 评测用：可固定“今天”（如活动当天 2026-11-14），否则取北京时间的今天
	const today = parseIsoDate(asString(prop(body, "today")) ?? "") ?? todayInChina();
	const events =
		prop(body, "offline") === true
			? planOffline(text, today)
			: planStream(text, { callModel: workersAi, thinking, today });

	// 推送开始前就能发现的错误（如输入校验），以普通 JSON + 4xx/5xx 返回
	let first: IteratorResult<PlanEvent>;
	try {
		first = await events.next();
	} catch (error) {
		return errorResponse(error);
	}

	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();
	const encoder = new TextEncoder();
	const send = (data: object) => writer.write(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));

	// 不 await：响应先返回给浏览器，事件随编排进度逐个写入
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

interface ToolCallSlot {
	id: string;
	name: string;
	arguments: string;
}

/** 以流式 function calling 调用 Workers AI：逐块产出思维链，返回正文与拼接好的工具调用。 */
const workersAi: ModelCaller = async function* (messages: Array<ChatMessage>, thinking: boolean) {
	let stream: ReadableStream<unknown>;
	try {
		stream = await env.AI.run(env.MODEL, {
			messages,
			tools: TOOL_SCHEMAS,
			tool_choice: "auto",
			stream: true,
			max_tokens: 4096,
			temperature: 0.1,
			// GLM / Qwen 等模型通过 chat template 开关思考
			chat_template_kwargs: { enable_thinking: thinking },
		});
	} catch (error) {
		const message = errorMessage(error);
		if (QUOTA_PATTERN.test(message)) {
			throw new AgentError("今日免费模型额度已用完，请明天再试，或勾选「离线规则模式」体验", 429);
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
			// 兼容 Workers AI 旧格式 { response }
			content += asString(prop(chunk, "response")) ?? "";
			continue;
		}
		const reasoning =
			asString(prop(delta, "reasoning_content")) ?? asString(prop(delta, "reasoning"));
		if (reasoning) {
			yield reasoning;
		}
		content += asString(prop(delta, "content")) ?? "";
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

// 工具参数在这里只做 JSON 解析，取值由工具层 checkArgs 校验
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

function errorResponse(error: unknown): Response {
	if (error instanceof AgentError) {
		return json(error.status, { error: error.message });
	}
	return json(502, { error: errorMessage(error) });
}

function json(status: number, data: unknown): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8" },
	});
}
