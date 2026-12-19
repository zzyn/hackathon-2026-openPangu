/**
 * 分诊核心逻辑：提示词、输出解析与规范化。
 *
 * 与 Python 版 code/triage.py 保持同一套规则（部门职责、边界规则、紧急度标准、
 * 同义词映射、reason 截断），只把模型调用换成 Cloudflare Workers AI。
 */

export const MAX_INPUT_LEN = 50;
export const MAX_REASON_LEN = 20;

// 部门与紧急度的唯一定义：提示词、校验、/api/meta（前端队列）都从这里生成
export const DEPTS = ["IT", "HR", "财务", "行政", "其他"] as const;
export const URGENCIES = ["高", "一般", "低"] as const;
export type Dept = (typeof DEPTS)[number];
export type Urgency = (typeof URGENCIES)[number];

const DEPT_SCOPES: Record<Dept, string> = {
	IT: "电脑、显示器、投影仪、打印机等电子设备故障，网络、账号权限、软件、邮箱、系统问题",
	HR: "招聘面试、入离职手续、请假年假、考勤、薪酬社保政策、培训、员工关系",
	财务: "报销、发票、付款、借款、预算、工资发放异常",
	行政: "桌椅等家具、会议室预订与场地设施、空调水电、门禁工牌、办公用品、快递、保洁、车辆",
	其他: "无法归入以上部门的问题",
};

const URGENCY_RULES: Record<Urgency, string> = {
	高: '影响当天工作或有明确临近截止时间（如"下午要交"、"马上"、"无法工作"）',
	一般: "需要处理但不影响当下工作",
	低: "咨询类、了解信息、无时间压力",
};

// 跨部门的边界规则：设备类问题按「电子设备 / 家具设施」划分，入职开通账号等按实际处理人划分
const BOUNDARY_RULES = [
	"电子设备（含会议室里的投影仪、显示屏）故障归 IT；家具、空调、照明等场地设施归行政",
	"新员工的电脑、账号、权限开通归 IT；入职手续、合同、档案归 HR",
];

// 模型偶尔会输出 "IT部"、"人力资源" 之类的同义写法，这里统一映射回规范枚举值
const DEPT_ALIASES: Record<string, Dept> = {
	...Object.fromEntries(DEPTS.map((d) => [d, d])),
	IT部: "IT",
	信息技术: "IT",
	技术部: "IT",
	HR部: "HR",
	人力: "HR",
	人力资源: "HR",
	人事: "HR",
	财务部: "财务",
	行政部: "行政",
	其它: "其他",
	其他部: "其他",
};
const URGENCY_ALIASES: Record<string, Urgency> = {
	...Object.fromEntries(URGENCIES.map((u) => [u, u])),
	紧急: "高",
	high: "高",
	中: "一般",
	普通: "一般",
	medium: "一般",
	不急: "低",
	low: "低",
};

const quoted = (values: ReadonlyArray<string>) => values.map((v) => `"${v}"`).join("、");

function buildSystemPrompt(): string {
	const deptLines = Object.entries(DEPT_SCOPES)
		.map(([d, scope]) => `  - ${d}：${scope}`)
		.join("\n");
	const urgencyLines = Object.entries(URGENCY_RULES)
		.map(([u, rule]) => `  - ${u}：${rule}`)
		.join("\n");
	const boundaryLines = BOUNDARY_RULES.map((rule) => `  - ${rule}`).join("\n");
	return `你是企业内部的工单分诊助手。根据员工的一句话问题描述，判断应转给哪个部门、紧急程度和判断依据。

只输出一个 JSON 对象，恰好包含 3 个字段，不要输出任何其他文字、解释或 Markdown：
{"dept": "...", "urgency": "...", "reason": "..."}

字段约束：
- dept：只能是 ${quoted(DEPTS)} 之一
${deptLines}
  边界规则：
${boundaryLines}
- urgency：只能是 ${quoted(URGENCIES)} 之一
${urgencyLines}
- reason：判断依据，严格不超过 ${MAX_REASON_LEN} 个字（建议 10~15 字），简洁说明部门与紧急度的理由

示例：
输入：打印机卡纸了，明天才用
输出：{"dept": "IT", "urgency": "低", "reason": "打印设备故障，明天才用不急"}`;
}

export const SYSTEM_PROMPT = buildSystemPrompt();

export interface TriageResult {
	dept: Dept;
	urgency: Urgency;
	reason: string;
}

/** 分诊失败，message 可直接展示给用户。 */
export class TriageError extends Error {
	constructor(
		message: string,
		readonly status = 502,
	) {
		super(message);
	}
}

export function metadata() {
	return { depts: DEPTS, urgencies: URGENCIES, maxInputLen: MAX_INPUT_LEN };
}

/** 按字符（而非 UTF-16 码元）计长度。 */
const charLength = (s: string) => Array.from(s).length;

export function validateInput(text: unknown): string {
	if (typeof text !== "string" || !text.trim()) {
		throw new TriageError("请输入问题描述", 400);
	}
	const trimmed = text.trim();
	if (charLength(trimmed) > MAX_INPUT_LEN) {
		throw new TriageError(`描述不能超过 ${MAX_INPUT_LEN} 字`, 400);
	}
	return trimmed;
}

/** 读取未知 JSON 值上的一个字段；不是对象或没有该字段时返回 undefined。 */
// 这里就是 JSON 的解析边界：调用方拿到后立即用 typeof / Array.isArray 收窄，不再往外传
// oxlint-disable-next-line quality/no-unknown-returns
export function prop(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	return Object.entries(value).find(([k]) => k === key)?.[1];
}

/** 模型返回的原始字段，取值未经校验。 */
export interface RawTriage {
	dept?: unknown;
	urgency?: unknown;
	reason?: unknown;
}

/** 从模型回复中取出 JSON 对象，兼容 <think> 思维链和 ```json 代码块。 */
export function extractJson(content: string): RawTriage {
	const cleaned = content.replaceAll(/<think>[\s\S]*?<\/think>/g, "");
	// 只截到最后一个 }，避免回复尾部附带解释时解析失败
	const match = cleaned.match(/\{[\s\S]*\}/);
	if (!match) {
		const snippet = cleaned.trim().slice(0, 40) || "空回复";
		throw new TriageError(`模型未返回 JSON 结果：${snippet}`);
	}
	let data: unknown;
	try {
		data = JSON.parse(match[0]);
	} catch {
		throw new TriageError("模型返回的 JSON 无法解析");
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		throw new TriageError("模型返回格式不正确");
	}
	return { dept: prop(data, "dept"), urgency: prop(data, "urgency"), reason: prop(data, "reason") };
}

const asText = (v: unknown) => (v === undefined || v === null ? "" : String(v)).trim();

/** 强制输出恰好 3 个合法字段：多余字段丢弃，枚举值不合法则报错。 */
export function normalize(data: RawTriage): TriageResult {
	const rawDept = asText(data.dept);
	const dept = DEPT_ALIASES[rawDept] ?? DEPT_ALIASES[rawDept.toUpperCase()];
	const urgency = URGENCY_ALIASES[asText(data.urgency).toLowerCase()];
	const reason = asText(data.reason);

	if (!dept) {
		throw new TriageError(`模型返回的部门不合法：${String(data.dept)}`);
	}
	if (!urgency) {
		throw new TriageError(`模型返回的紧急度不合法：${String(data.urgency)}`);
	}
	if (!reason) {
		throw new TriageError("模型未给出判断依据");
	}
	return { dept, urgency, reason: shortenReason(reason) };
}

/** 超长时优先在标点处截断，避免把词语切成半截（如"无紧急时间压"）。 */
export function shortenReason(reason: string): string {
	const chars = Array.from(reason.replace(/[。.，,；;]+$/, ""));
	if (chars.length <= MAX_REASON_LEN) {
		return chars.join("");
	}
	const head = chars.slice(0, MAX_REASON_LEN + 1);
	let cut = -1;
	head.forEach((c, i) => {
		if ("，,；;。".includes(c)) {
			cut = i;
		}
	});
	// 标点太靠前会丢掉太多信息，此时退回硬截断
	if (cut >= Math.floor(MAX_REASON_LEN / 2)) {
		return chars.slice(0, cut).join("");
	}
	return chars.slice(0, MAX_REASON_LEN).join("");
}
