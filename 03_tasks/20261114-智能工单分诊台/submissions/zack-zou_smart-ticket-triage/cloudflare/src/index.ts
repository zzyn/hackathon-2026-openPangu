/**
 * 工单智能分诊台 · Cloudflare Workers 版。
 *
 * 接口与 Python 版 code/server.py 一致，前端 code/static/index.html 无需改动即可复用：
 *   GET  /api/meta            部门、紧急度、输入长度上限、默认思考模式、模型名
 *   POST /api/triage          {"text", "thinking"?} -> {"dept", "urgency", "reason"}
 *   POST /api/triage/stream   同上，以 SSE 推送 reasoning / retry / result / error 事件
 * 其余路径由静态资源（index.html）处理。
 */
import { env } from "cloudflare:workers";
import {
	SYSTEM_PROMPT,
	TriageError,
	extractJson,
	metadata,
	normalize,
	prop,
	validateInput,
} from "./triage.ts";
import type { TriageResult } from "./triage.ts";

const MAX_BODY = 4096;
const RETRIES = 1;
const RETRY_BACKOFF_MS = 1000;

type TriageEvent =
	| { type: "reasoning"; delta: string }
	| { type: "retry"; message: string }
	| { type: "result"; result: TriageResult };

/** 可重试的错误：模型偶发输出不合法、上游临时故障。 */
class RetryableError extends Error {}

/** 每日免费额度用完（Workers AI 错误码 4006）时重试无意义，直接提示。 */
const QUOTA_PATTERN = /4006|neurons|daily free allocation/i;

export default {
	async fetch(request): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (pathname === "/api/meta" && request.method === "GET") {
			return json(200, {
				...metadata(),
				thinkingDefault: true,
				modelLabel: env.MODEL_LABEL,
				modelShort: env.MODEL_SHORT,
			});
		}
		if (pathname === "/api/triage" || pathname === "/api/triage/stream") {
			if (request.method !== "POST") {
				return json(405, { error: "method not allowed" });
			}
			return handleTriage(request, pathname.endsWith("/stream"));
		}
		return json(404, { error: "not found" });
	},
} satisfies ExportedHandler;

async function handleTriage(request: Request, stream: boolean): Promise<Response> {
	// 页面公开后任何人都能调用，按来源 IP 限流，保护每日免费额度
	const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
	const { success } = await env.RATE_LIMITER.limit({ key: ip });
	if (!success) {
		return json(429, { error: "请求过于频繁，请稍后再试" });
	}

	let text: string;
	let thinking: boolean;
	try {
		({ text, thinking } = await readRequest(request));
	} catch (error) {
		if (error instanceof TriageError) {
			return json(error.status, { error: error.message });
		}
		throw error;
	}

	if (!stream) {
		try {
			let result: TriageResult | undefined;
			for await (const event of triageStream(text, thinking)) {
				if (event.type === "result") {
					result = event.result;
				}
			}
			return json(200, result);
		} catch (error) {
			return errorResponse(error);
		}
	}

	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();
	const encoder = new TextEncoder();
	const send = (data: object) => writer.write(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));

	// 不 await：响应先返回给浏览器，事件随模型输出逐个写入
	void (async () => {
		try {
			for await (const event of triageStream(text, thinking)) {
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

async function readRequest(request: Request): Promise<{ text: string; thinking: boolean }> {
	const raw = await request.text();
	if (!raw || raw.length > MAX_BODY) {
		throw new TriageError("请求体为空或过大", 400);
	}
	let body: unknown;
	try {
		body = JSON.parse(raw);
	} catch {
		throw new TriageError("请求格式错误", 400);
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new TriageError("请求格式错误", 400);
	}
	const thinking = prop(body, "thinking");
	return {
		text: validateInput(prop(body, "text")),
		thinking: typeof thinking === "boolean" ? thinking : true,
	};
}

/**
 * 流式分诊：依次产出 reasoning 片段、可能的 retry，最后产出 result。
 * 模型偶发输出不合法或上游临时故障时退避重试一次；额度用完不重试。
 */
async function* triageStream(text: string, thinking: boolean): AsyncGenerator<TriageEvent> {
	let lastError: Error | undefined;
	for (let attempt = 0; attempt <= RETRIES; attempt++) {
		if (attempt) {
			yield { type: "retry", message: lastError?.message ?? "重试" };
			await new Promise<void>((resolve) => {
				setTimeout(resolve, RETRY_BACKOFF_MS * attempt);
			});
		}
		let content = "";
		try {
			for await (const chunk of streamModel(text, thinking)) {
				if (chunk.reasoning) {
					yield { type: "reasoning", delta: chunk.reasoning };
				}
				if (chunk.content) {
					content += chunk.content;
				}
			}
		} catch (error) {
			if (error instanceof TriageError) {
				throw error;
			}
			lastError = new RetryableError(`模型服务暂时不可用（${errorMessage(error)}）`);
			continue;
		}
		try {
			yield { type: "result", result: normalize(extractJson(content)) };
			return;
		} catch (error) {
			// 兜底：模型偶发输出不合法时重试一次
			lastError = new RetryableError(
				`${errorMessage(error)}（模型原文：${content.trim().slice(0, 60)}）`,
			);
		}
	}
	throw new TriageError(lastError?.message ?? "分诊失败");
}

interface ModelChunk {
	reasoning?: string;
	content?: string;
}

/** 调用 Workers AI 并逐块产出思维链与正文。 */
async function* streamModel(text: string, thinking: boolean): AsyncGenerator<ModelChunk> {
	let body: ReadableStream<unknown>;
	try {
		body = await env.AI.run(env.MODEL, {
			messages: [
				{ role: "system", content: SYSTEM_PROMPT },
				{ role: "user", content: `输入：${text}` },
			],
			stream: true,
			max_tokens: 2048,
			temperature: 0.1,
			// GLM / Qwen 等模型通过 chat template 开关思考，关闭后单次约 1~2 秒
			chat_template_kwargs: { enable_thinking: thinking },
		});
	} catch (error) {
		if (QUOTA_PATTERN.test(errorMessage(error))) {
			throw new TriageError("今日免费模型额度已用完，请明天再试", 429);
		}
		throw error;
	}

	for await (const data of sseData(body)) {
		if (data === "[DONE]") {
			return;
		}
		let chunk: unknown;
		try {
			chunk = JSON.parse(data);
		} catch {
			continue;
		}
		// 兼容两种流式格式：OpenAI 风格的 choices[0].delta，以及 Workers AI 旧模型的 { response }
		const choices = prop(chunk, "choices");
		const delta = Array.isArray(choices) ? prop(choices[0], "delta") : undefined;
		if (delta) {
			yield {
				reasoning: asString(prop(delta, "reasoning_content")) ?? asString(prop(delta, "reasoning")),
				content: asString(prop(delta, "content")),
			};
		} else {
			yield { content: asString(prop(chunk, "response")) };
		}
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
		let newline: number;
		while ((newline = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (line.startsWith("data:")) {
				yield line.slice(5).trim();
			}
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

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function errorMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

function errorResponse(e: unknown): Response {
	if (e instanceof TriageError) {
		return json(e.status, { error: e.message });
	}
	return json(502, { error: errorMessage(e) });
}

function json(status: number, data: unknown): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8" },
	});
}
