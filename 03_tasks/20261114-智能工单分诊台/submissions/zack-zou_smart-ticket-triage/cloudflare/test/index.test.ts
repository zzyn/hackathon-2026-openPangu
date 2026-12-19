import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import {
	DEPTS,
	SYSTEM_PROMPT,
	TriageError,
	extractJson,
	normalize,
	shortenReason,
	validateInput,
} from "../src/triage.ts";

// 这些用例与 Python 版 code/tests/test_triage.py 对应，保证两个版本的规则一致；均不调用模型

describe("validateInput", () => {
	it("去掉首尾空白", () => expect(validateInput("  打印机坏了 ")).toBe("打印机坏了"));
	it("拒绝空输入", () => expect(() => validateInput("  ")).toThrow("请输入问题描述"));
	it("拒绝非字符串", () => expect(() => validateInput(123)).toThrow(TriageError));
	it("按字符计 50 字上限", () => {
		expect(validateInput("字".repeat(50))).toHaveLength(50);
		expect(() => validateInput("字".repeat(51))).toThrow("不能超过 50 字");
	});
});

describe("extractJson", () => {
	it("解析纯 JSON", () =>
		expect(extractJson('{"dept":"IT","urgency":"高","reason":"x"}').dept).toBe("IT"));
	it("去掉 <think> 思维链", () =>
		expect(extractJson('<think>{"dept":"HR"}</think>{"dept":"IT"}').dept).toBe("IT"));
	it("兼容 ```json 代码块与前后说明", () =>
		expect(extractJson('结果如下：\n```json\n{"dept":"财务"}\n```\n以上').dept).toBe("财务"));
	it("没有 JSON 时报错", () => expect(() => extractJson("我不知道")).toThrow("未返回 JSON"));
	it("JSON 损坏时报错", () => expect(() => extractJson('{"dept":}')).toThrow("无法解析"));
});

describe("normalize", () => {
	it("只保留 3 个字段", () => {
		const r = normalize(
			extractJson('{"dept": "IT", "urgency": "高", "reason": "电脑故障", "extra": 1}'),
		);
		expect(Object.keys(r).sort()).toEqual(["dept", "reason", "urgency"]);
	});
	it("映射同义写法", () => {
		expect(normalize({ dept: "人力资源", urgency: "紧急", reason: "x" })).toMatchObject({
			dept: "HR",
			urgency: "高",
		});
		expect(normalize({ dept: "it", urgency: "Low", reason: "x" })).toMatchObject({
			dept: "IT",
			urgency: "低",
		});
	});
	it("非法部门报错", () =>
		expect(() => normalize({ dept: "法务", urgency: "高", reason: "x" })).toThrow("部门不合法"));
	it("非法紧急度报错", () =>
		expect(() => normalize({ dept: "IT", urgency: "很急", reason: "x" })).toThrow("紧急度不合法"));
	it("缺少 reason 报错", () =>
		expect(() => normalize({ dept: "IT", urgency: "高" })).toThrow("判断依据"));
});

describe("shortenReason", () => {
	it("短句只去掉末尾标点", () => expect(shortenReason("电脑故障。")).toBe("电脑故障"));
	it("超长时在标点处截断", () =>
		expect(shortenReason("显示器闪屏属于电子设备故障，影响工作但无明确截止时间")).toBe(
			"显示器闪屏属于电子设备故障",
		));
	it("标点太靠前时硬截断到 20 字", () =>
		expect(Array.from(shortenReason("故障，" + "字".repeat(30)))).toHaveLength(20));
});

it("系统提示词包含全部部门", () => {
	for (const d of DEPTS) {
		expect(SYSTEM_PROMPT).toContain(`"${d}"`);
	}
});

describe("接口", () => {
	it("GET /api/meta 返回部门和模型名", async () => {
		const resp = await exports.default.fetch("https://example.com/api/meta");
		expect(resp.status).toBe(200);
		expect(await resp.json()).toMatchObject({
			depts: DEPTS,
			maxInputLen: 50,
			modelLabel: expect.stringContaining("GLM"),
		});
	});

	it("空输入返回 400，不调用模型", async () => {
		const resp = await exports.default.fetch("https://example.com/api/triage/stream", {
			method: "POST",
			body: JSON.stringify({ text: " " }),
		});
		expect(resp.status).toBe(400);
		expect(await resp.json()).toEqual({ error: "请输入问题描述" });
	});

	it("请求体不是 JSON 返回 400", async () => {
		const resp = await exports.default.fetch("https://example.com/api/triage", {
			method: "POST",
			body: "not json",
		});
		expect(resp.status).toBe(400);
	});

	it("GET 分诊接口返回 405", async () => {
		const resp = await exports.default.fetch("https://example.com/api/triage");
		expect(resp.status).toBe(405);
	});
});
