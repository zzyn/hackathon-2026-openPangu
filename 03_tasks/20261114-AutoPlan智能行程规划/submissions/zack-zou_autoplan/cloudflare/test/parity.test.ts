/**
 * 与 Python 版逐项比对：fixtures/python-parity.json 由 scripts/gen_parity_fixtures.py 用 Python 版生成。
 * Repo 直接用 Python 版 SQLite 中各表的原始行构造（等同于线上从 D1 读到的数据）。
 */
import { describe, expect, it } from "vite-plus/test";
import { planOffline } from "../src/agent.ts";
import type { PlanEvent } from "../src/agent.ts";
import { Repo } from "../src/repo.ts";
import type { Dataset } from "../src/repo.ts";
import { parseRequest, requestToDict } from "../src/request-parser.ts";
import { Session, auditNumbers } from "../src/tools.ts";
import { parseIsoDate, prop } from "../src/util.ts";
import fixtures from "./fixtures/python-parity.json";

const day = (iso: string) => parseIsoDate(iso) ?? 0;
const dataset: Dataset = fixtures.rows;
const repo = new Repo(dataset);
const TODAY = day(fixtures.today);

/** 参数错误的提示由语言运行时生成（Python 为函数签名报错），只比对前缀。 */
// oxlint-disable-next-line quality/no-unknown-returns -- 测试辅助：结果直接交给 toEqual 比对
function normalizeError(result: unknown): unknown {
	const error = prop(result, "error");
	if (typeof error === "string" && error.startsWith("参数不正确")) {
		return { error: "参数不正确" };
	}
	return result;
}

/** Cloudflare 版接入实时天气后，「天气样例」的措辞改为「天气数据」；比对时统一措辞。 */
function canon<T>(value: T): T {
	const text = JSON.stringify(value).replaceAll("天气数据", "天气样例");
	const parsed: T = JSON.parse(text);
	return parsed;
}

async function collect(stream: AsyncGenerator<PlanEvent>): Promise<Array<PlanEvent>> {
	const events: Array<PlanEvent> = [];
	for await (const e of stream) {
		events.push(e);
	}
	return events;
}

describe("需求解析与 Python 版一致", () => {
	it(`${fixtures.parses.length} 条（4 个不同的“今天”）`, () => {
		for (const { text, today, result } of fixtures.parses) {
			expect(requestToDict(parseRequest(text, day(today), repo)), `${today} ${text}`).toEqual(
				result,
			);
		}
	});
});

describe("工具返回与 Python 版一致", () => {
	it(`${fixtures.tools.length} 次连续调用（同一会话）`, () => {
		const session = new Session(repo, TODAY);
		for (const { name, args, result } of fixtures.tools) {
			expect(
				canon(normalizeError(session.run(name, args))),
				`${name} ${JSON.stringify(args)}`,
			).toEqual(normalizeError(result));
		}
	});
});

describe("离线编排与 Python 版一致（12 条评测用例）", () => {
	for (const c of fixtures.offline) {
		it(c.text, async () => {
			const events = await collect(planOffline(c.text, { repo, today: TODAY }));
			const final = events.at(-1);
			expect(final?.type).toBe("final");
			if (final?.type !== "final") {
				return;
			}
			expect(final.toolCalls).toEqual(c.toolCalls);
			const results = events
				.filter((e) => e.type === "tool_result")
				.map((e) => ({ name: e.name, result: e.result }));
			expect(canon(results)).toEqual(c.toolResults);
			expect(canon(final.plan)).toEqual(c.plan);
			expect(final.request).toEqual(c.request);
			expect(canon(final.answer)).toBe(c.answer);
			expect(final.audit).toEqual(c.audit);
		});
	}
});

describe("页面确认字段（ui overrides）与 Python 版一致", () => {
	for (const c of fixtures.overrides) {
		it(`${c.text} + ${JSON.stringify(c.overrides)}`, async () => {
			const events = await collect(
				planOffline(c.text, { repo, today: TODAY, uiOverrides: c.overrides }),
			);
			const final = events.at(-1);
			if (final?.type !== "final") {
				throw new Error("没有 final 事件");
			}
			expect(canon(final.plan)).toEqual(c.plan);
			expect(canon(final.answer)).toBe(c.answer);
			expect(final.audit).toEqual(c.audit);
		});
	}
});

describe("数字溯源与 Python 版一致", () => {
	it(`${fixtures.audits.length} 个边界样例`, () => {
		for (const { answer, evidence, result } of fixtures.audits) {
			expect(auditNumbers(answer, evidence), answer).toEqual(result);
		}
	});
});
